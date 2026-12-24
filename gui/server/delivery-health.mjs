// A rolling dashboard, read from run records and the archive's run indexes.
// Never extracts an archive, runs Git, or returns commands, logs or diagnostics.
import fs from 'node:fs/promises'
import path from 'node:path'
import { isIssueId } from './issues.js'
import { deliveryOf } from './supervisor-overview.mjs'
import { attemptStats } from './runtime/check-timings.mjs'
import { blockingTests, recurringTests } from './runtime/recurring-tests.mjs'
import { timeSplit } from './runtime/run-metrics.mjs'
import { readRegularFile } from './runtime/persistence.mjs'

const WEEK = 7 * 86400_000
// refactoring: a removed playbook whose recorded runs still count.
const legacy = new Set(['implementation', 'plan-and-implement', 'prompt', 'refactoring'])
const ended = new Set(['blocked', 'failed', 'completed', 'cancelled'])
const safeCount = n => Number.isSafeInteger(n) && n >= 0
const peak = (out, key, n) => { if (Number.isFinite(n) && n >= 0) out[key] = Math.max(out[key] ?? 0, n) }

function addDrive (out, { cache, resources }) {
  if (cache && [cache.reused, cache.fresh, cache.failed ?? 0].every(safeCount)) {
    out.measuredDrives++
    out.reused += cache.reused
    out.tested += cache.fresh + (cache.failed ?? 0)
    if (safeCount(cache.savedMs)) out.savedMs += cache.savedMs
    if (cache.unknown || (cache.reused && !safeCount(cache.savedMs))) out.unknownSavings++
  }
  if (!resources) return
  out.sampledDrives++
  peak(out, 'peakPSI', resources.host?.maxSomeAvg10)
  peak(out, 'peakSwapKiB', resources.host?.maxSwapKiB)
  peak(out, 'peakInPagesPerSec', resources.host?.peakInPagesPerSec)
  peak(out, 'instancePeak', resources.instance?.MemoryPeak)
  peak(out, 'instanceSwapPeak', resources.instance?.MemorySwapPeak)
  peak(out, 'gcProfileMaxMs', resources.gcProfileMaxMs)
  peak(out, 'panelMaxGcMs', resources.panelGC?.longestMs)
}

function emptyDrives () {
  return { tested: 0, reused: 0, measuredDrives: 0, savedMs: 0, unknownSavings: 0, sampledDrives: 0 }
}

// The newest revision usually appears in both lists. Earlier records keep
// only timings in history, so use the full drive as a fallback where present.
function driveStats (run) {
  const out = emptyDrives()
  const seen = new Set()
  for (const h of run.checkHistory ?? []) {
    if (h.runs?.some(t => t.cache || t.resources)) {
      for (const t of h.runs) addDrive(out, t)
      if (h.dir) seen.add(h.dir)
    }
  }
  for (const c of [...(run.checkResults ?? []), ...(run.priorCheckResults ?? [])]) {
    if (c.dir && seen.has(c.dir)) continue
    for (const t of [...(c.attempts ?? []), c]) addDrive(out, attemptStats(t))
    if (c.dir) seen.add(c.dir)
  }
  return out
}

export function codeRun (run, { project, issue, now }) {
  if (!run?.runId || typeof run.runId !== 'string' || typeof run.status !== 'string') throw new Error('incomplete run record')
  const start = Date.parse(run.startedAt)
  if (!Number.isFinite(start)) throw new Error('missing start')
  if (start < now - WEEK || start > now || !ended.has(run.status)) return null
  if (!(run.playbook?.writesCode ?? legacy.has(run.playbook?.id))) return null
  const delivery = deliveryOf(run)
  const { checksMs, checksAloneMs } = timeSplit(run, now)
  return { project, issue, runId: run.runId, start, at: run.endedAt ?? run.startedAt, status: run.status, delivery: delivery?.kind ?? null,
    checksMs, checksAloneMs, drives: driveStats(run), blocking: delivery ? [] : blockingTests(run) }
}

function totals (runs) {
  const out = { runs: runs.length, delivered: 0, manual: 0, blocked: 0, failed: 0, checksMs: 0, undeliveredChecksMs: 0,
    undeliveredAloneMs: 0, measuredRuns: 0, ...emptyDrives() }
  for (const r of runs) {
    if (r.delivery) out.delivered++
    if (r.delivery === 'manual') out.manual++
    if (['blocked', 'failed'].includes(r.status)) out[r.status]++
    out.checksMs += r.checksMs
    if (!r.delivery) {
      out.undeliveredChecksMs += r.checksMs
      out.undeliveredAloneMs += r.checksAloneMs
    }
    if (r.drives.measuredDrives) out.measuredRuns++
    for (const [k, v] of Object.entries(r.drives)) {
      if (k in emptyDrives()) out[k] += v
      else peak(out, k, v)
    }
  }
  return out
}

// Single flight across visitors. Cache only the small summaries, keyed on
// file identity. Reapply the time boundary even on a hit. Directory changes
// while an issue moves between live and packed copies deduplicate by run.
export function createDeliveryHealth ({ issuesDir, listProjectIds, clock = Date.now, ttl = 60_000 }) {
  let cache = new Map(), report, inFlight
  async function collect (now) {
    const next = new Map(), rows = new Map(), partial = new Set()
    const projects = [...new Set(await listProjectIds())].sort()
    async function list (dir) {
      try {
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error('invalid directory')
        return await fs.readdir(dir, { withFileTypes: true })
      } catch (e) {
        if (e.code !== 'ENOENT') partial.add(dir)
        return []
      }
    }
    async function records (file, project, issue, archived) {
      try {
        const s = await fs.lstat(file)
        if (!s.isFile() || s.size > 32 * 1024 * 1024) throw new Error('invalid index')
        // Neither the record nor a packed copy can predate the run it describes.
        if (Math.max(s.mtimeMs, s.ctimeMs) < now - WEEK) return
        const tag = [s.dev, s.ino, s.mtimeMs, s.ctimeMs, s.size].join('/')
        let item = cache.get(file)
        if (!item || item.tag !== tag || now < item.readAt || now >= item.recheckAt) {
          const content = JSON.parse(await readRegularFile(file, 'utf8'))
          if (archived && !Array.isArray(content)) throw new Error('invalid archive run index')
          item = { tag, readAt: now, recheckAt: Infinity, rows: [], partial: false }
          for (const run of archived ? content : [content]) {
            try {
              const row = codeRun(run, { project, issue, now })
              if (row) item.rows.push(row)
              // A concurrently created run may start just after collect()'s
              // snapshot time. Include it on the next eligible read.
              else if (Date.parse(run.startedAt) > now) item.recheckAt = Math.min(item.recheckAt, Date.parse(run.startedAt))
            } catch { item.partial = true }
          }
        }
        next.set(file, item)
        if (item.partial) partial.add(file)
        for (const row of item.rows) if (row.start >= now - WEEK && row.start <= now) rows.set(JSON.stringify([project, issue, row.runId]), row)
      } catch { partial.add(file) }
    }
    for (const project of projects) {
      if (!project || project === '.' || project === '..' || path.basename(project) !== project) throw new Error('invalid project')
      const dir = path.join(issuesDir, project), archive = path.join(issuesDir, '.archive', project)
      const packed = await list(archive)
      const indexes = new Set(packed.filter(e => e.name.endsWith('.runs.json')).map(e => e.name.slice(0, -10)))
      for (const e of packed) {
        if (!e.name.endsWith('.tar.gz') || indexes.has(e.name.slice(0, -7))) continue
        const bundle = path.join(archive, e.name)
        const s = await fs.lstat(bundle).catch(() => null)
        if (!s || Math.max(s.mtimeMs, s.ctimeMs) >= now - WEEK) partial.add(bundle)
      }
      for (const issue of indexes) if (isIssueId(issue)) await records(path.join(archive, issue + '.runs.json'), project, issue, true)
      for (const e of await list(dir)) {
        if (!isIssueId(e.name) || !e.isDirectory()) continue
        const folder = path.join(dir, e.name, 'runs')
        for (const r of await list(folder)) {
          if (!r.isDirectory() || /^(worktree|workspace)-/.test(r.name)) continue
          await records(path.join(folder, r.name, 'run.json'), project, e.name, false)
        }
      }
    }
    cache = next
    const runs = [...rows.values()]
    return { from: new Date(now - WEEK).toISOString(), at: new Date(now).toISOString(), incompleteFiles: partial.size,
      total: totals(runs), projects: projects.map(project => {
        const group = runs.filter(r => r.project === project)
        // A busy project's warnings must not crowd out the selected one's.
        return { project, ...totals(group), recurring: recurringTests(group, 12) }
      }).filter(p => p.runs),
      recurring: recurringTests(runs, 12) }
  }
  return async () => {
    const now = clock()
    if (report && now >= Date.parse(report.at) && now - Date.parse(report.at) < ttl) return report
    inFlight ??= collect(now).then(result => (report = result)).finally(() => { inFlight = null })
    return inFlight
  }
}
