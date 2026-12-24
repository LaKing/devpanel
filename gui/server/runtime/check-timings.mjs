import { exitedOnItsOwn } from './instance-drive.mjs'

// Keep command measurements when another revision replaces checkResults.
// The smoke already accounts for commands reused in a continued full drive.
export function attemptStats ({ stored, resources, cache }) {
  const counts = stored?.tested && stored.tests ? { ...stored.tests, savedMs: stored.saved?.ms ?? null, unknown: stored.saved?.unknown ?? 0 } : cache
  return { ...(resources ? { resources } : {}), ...(counts ? { cache: counts } : {}) }
}

export function attemptTiming ({ at, durationMs, commands, stored, resources, cache }) {
  const timing = { at, durationMs }
  Object.assign(timing, attemptStats({ stored, resources, cache }))
  if (Array.isArray(commands)) timing.commands = commands.filter(c => !c.fromSmoke).map(c => ({
    id: c.id, durationMs: c.durationMs ?? null, passed: c.passed, ...(c.timedOut ? { timedOut: true } : {}),
    // A signal, a launch failure or a timeout: such a command gave no answer (module-proof.mjs).
    ...(c.passed === false && !exitedOnItsOwn(c) ? { interrupted: true } : {})
  }))
  return timing
}

export function commandTimingProblem (commands) {
  if (commands === undefined) return null
  if (!Array.isArray(commands)) return 'commands is not an array'
  for (const [i, c] of commands.entries()) {
    if (typeof c?.id !== 'string' || !c.id || typeof c.passed !== 'boolean' || (c.timedOut !== undefined && typeof c.timedOut !== 'boolean') ||
        (c.durationMs !== null && !(Number.isFinite(c.durationMs) && c.durationMs >= 0))) return 'commands[' + i + '] has invalid timing data'
  }
  return null
}

// Sum actual command work. This can overlap reviews, waits or commands on
// another instance. The elapsed time calculation uses its own interval union.
export function commandTotals () {
  const groups = new Map()
  let recorded = 0, unrecorded = 0
  function add (tier, id, count, measured, durationMs, failed, timedOut) {
    const key = JSON.stringify([tier, id])
    let group = groups.get(key)
    if (!group) {
      group = { tier, id, count: 0, measured: 0, durationMs: 0, failed: 0, timedOut: 0 }
      groups.set(key, group)
    }
    group.count += count
    group.measured += measured
    group.durationMs += durationMs
    group.failed += failed
    group.timedOut += timedOut
  }
  return {
    history (checks) {
      for (const check of checks ?? []) {
        for (const attempt of check.runs ?? []) {
          if (!attempt.commands) { unrecorded++; continue }
          recorded++
          for (const c of attempt.commands) {
            add(check.tier ?? null, c.id, 1, Number(c.durationMs != null), c.durationMs ?? 0, Number(!c.passed), Number(c.timedOut === true))
          }
        }
      }
    },
    absorb (summary) {
      if (!summary) return
      recorded += summary.recorded
      unrecorded += summary.unrecorded
      for (const c of summary.groups) add(c.tier, c.id, c.count, c.measured, c.durationMs, c.failed, c.timedOut)
    },
    report () {
      return recorded || unrecorded ? { recorded, unrecorded, groups: [...groups.values()] } : undefined
    }
  }
}
