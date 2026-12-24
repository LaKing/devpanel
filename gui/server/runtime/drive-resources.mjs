// Diagnostic data only. /proc describes the panel's view of the host and a
// PerformanceObserver sees the panel's main isolate, never a remote worker.
import { performance, PerformanceObserver } from 'node:perf_hooks'
import { hostPlatform } from './platform.mjs'

function pressure (text, kind) {
  const match = text.match(new RegExp('^' + kind + ' avg10=([0-9.]+) ', 'm'))
  return match && Number.isFinite(+match[1]) && +match[1] <= 100 ? +match[1] : null
}

export async function pressureNow (platform = hostPlatform()) {
  const { psi = '' } = await platform.memoryStats({ pressureOnly: true })
  return pressure(psi, 'some')
}

export function parseSample (mem, vm, psi, at) {
  const number = (text, name) => {
    const m = text.match(new RegExp('^' + name + ':?\\s+(\\d+)(?: kB)?$', 'm'))
    return m && Number.isSafeInteger(+m[1]) ? +m[1] : null
  }
  const total = number(mem, 'SwapTotal'), free = number(mem, 'SwapFree')
  return { at, availableKiB: number(mem, 'MemAvailable'),
    swapKiB: total != null && free != null && total >= free ? total - free : null,
    inPages: number(vm, 'pswpin'), outPages: number(vm, 'pswpout'),
    some: pressure(psi, 'some'), full: pressure(psi, 'full') }
}

async function sample (platform) {
  const { mem = '', vm = '', psi = '' } = await platform.memoryStats()
  return parseSample(mem, vm, psi, performance.now())
}

// vmstat counts pages. Keep the unit, including on hosts with non-4KiB pages.
export function addSample (host, point, previous) {
  if (point.availableKiB != null) host.minAvailableKiB = Math.min(host.minAvailableKiB ?? Infinity, point.availableKiB)
  for (const [field, key] of [['swapKiB', 'maxSwapKiB'], ['some', 'maxSomeAvg10'], ['full', 'maxFullAvg10']]) {
    if (point[field] != null) host[key] = Math.max(host[key] ?? 0, point[field])
  }
  const ms = point.at - previous?.at
  for (const [field, peak] of [['inPages', 'peakInPagesPerSec'], ['outPages', 'peakOutPagesPerSec']]) {
    if (ms > 0 && point[field] != null && previous[field] != null && point[field] >= previous[field]) {
      const delta = point[field] - previous[field]
      host[field] = (host[field] ?? 0) + delta
      if (ms >= 500) host[peak] = Math.max(host[peak] ?? 0, Math.round(delta * 1000 / ms))
    }
  }
  host.samples = (host.samples ?? 0) + 1
}

// One command's own CPU profile can attribute time to GC in a timeout. It
// often repeats in the log. Only the largest observation is meaningful here.
// The optional instance collector reports cgroup bytes since the unit started.
export function commandResources (command, { stdout, stderr }) {
  const fields = {}
  for (const text of [stderr, stdout]) {
    if (typeof text !== 'string' || !text.includes('(garbage collector)')) continue
    for (const m of text.matchAll(/\(garbage collector\) (\d{1,8}(?:\.\d{1,3})?)ms\b/g)) {
      fields.gcProfileMaxMs = Math.max(fields.gcProfileMaxMs ?? 0, +m[1])
    }
  }
  if (command.id === 'collect-instance-memory' && command.passed) {
    const instance = {}
    for (const m of (stdout ?? '').matchAll(/^(MemoryCurrent|MemoryPeak|MemorySwapCurrent|MemorySwapPeak)=(\d{1,16})$/gm)) {
      if (Number.isSafeInteger(+m[2])) instance[m[1]] = +m[2]
    }
    if (Object.keys(instance).length) fields.instance = instance
  }
  return fields
}

export function watchDrive ({ platform = hostPlatform(), readPoint = () => sample(platform), intervalMs = 2000 } = {}) {
  const host = {}, panelGC = { count: 0, totalMs: 0, longestMs: 0 }
  const observe = entries => {
    for (const e of entries) {
      panelGC.count++
      panelGC.totalMs += e.duration
      panelGC.longestMs = Math.max(panelGC.longestMs, e.duration)
    }
  }
  const gc = new PerformanceObserver(list => observe(list.getEntries()))
  gc.observe({ entryTypes: ['gc'] })
  let last, busy
  const tick = () => {
    busy = Promise.resolve().then(readPoint).then(point => {
      addSample(host, point, last)
      last = point
    }).catch(() => {}).finally(() => { busy = null })
    return busy
  }
  tick()
  const timer = setInterval(() => { if (!busy) tick() }, intervalMs)
  timer.unref()
  return async commands => {
    clearInterval(timer)
    observe(gc.takeRecords())
    gc.disconnect()
    await busy
    await tick()
    const result = { host, panelGC: { count: panelGC.count, totalMs: Math.round(panelGC.totalMs), longestMs: Math.round(panelGC.longestMs) } }
    for (const c of commands) {
      if (c.fromSmoke) continue
      if (c.gcProfileMaxMs != null) result.gcProfileMaxMs = Math.max(result.gcProfileMaxMs ?? 0, c.gcProfileMaxMs)
      if (c.instanceMemory) result.instance = c.instanceMemory
    }
    return result
  }
}
