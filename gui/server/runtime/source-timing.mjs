// Wall time of one apply-to-source delivery. The gate may wait during
// artifact publication or source application. Charge that time only once.
const phases = ['artifactMs', 'selectionMs', 'gateMs', 'lockMs', 'destinationMs', 'applicationMs']

export function sourceTimer (clock) {
  const ms = Object.fromEntries(phases.map(key => [key, 0]))
  let last = clock.now()
  let phase = 'applicationMs'
  let destinationReads = 0
  const enter = next => {
    const now = Math.max(last, clock.now())
    ms[phase] += now - last
    phase = next
    last = now
  }
  // These spans are nested, never parallel: e.g. a gate inside publication.
  return {
    async measure (key, fn) {
      const previous = phase
      enter(key)
      if (key === 'destinationMs') destinationReads++
      try { return await fn() } finally { enter(previous) }
    },
    finish () {
      enter(phase)
      return { totalMs: Object.values(ms).reduce((a, b) => a + b, 0), ...ms, destinationReads }
    }
  }
}

// Old runs did not measure this. Keep absence distinct from a recorded zero
// and never copy arbitrary data from imported receipts into the export.
export function sourceTimingOf (record) {
  const timing = record?.delivery?.sourceTiming
  if (!timing || record.delivery.action !== 'apply-to-source') return null
  const keys = ['totalMs', ...phases, 'destinationReads']
  if (!keys.every(k => Number.isSafeInteger(timing[k]) && timing[k] >= 0)) return null
  if (phases.reduce((sum, k) => sum + timing[k], 0) !== timing.totalMs) return null
  return Object.fromEntries(keys.map(k => [k, timing[k]]))
}
