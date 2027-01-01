/*
 * What the issue page says about a delivery-like action's answer (Finalize, Reconcile, Apply patch, Merge).
 * During a full verification such an action is accepted and waits for the cycle to end (server cycle-gates.mjs):
 * `{ status: 'waiting', cycleId }` is work in progress, never an error.
 */

/** A notice for an accepted action that waits for a full verification, else null. */
export function waitingNotice (result) {
  if (result?.status !== 'waiting') return null
  // Accepted and waiting for modules another run holds (module locks): it takes them and delivers by itself.
  if (result.waitingFor === 'modules') {
    // One rests on a lock or record nobody can read (module-locks/unreadable.mjs): a person has to clear it.
    const broken = result.holders?.find((h) => h.unreadable)
    if (broken) return `Accepted: waiting for ${(result.modules ?? []).join(', ') || 'its modules'} before delivering, but ${broken.unreadable.file} cannot be read (${broken.unreadable.error}). An operator has to restore or remove that file; then it goes on by itself.`
    const runs = [...new Set((result.holders ?? []).map((h) => h.runId).filter(Boolean))]
    return `Accepted: waiting for ${(result.modules ?? []).join(', ') || 'its modules'}${runs.length ? `, held by run ${runs.join(', ')}` : ''}, before delivering. It goes on by itself.`
  }
  const before = result.waitingFor === 'reconcile' ? 'reconciling' : ['integrate', 'integration-reconcile'].includes(result.waitingFor) ? 'merging' : 'delivering'
  return `Accepted: waiting for full verification ${result.cycleId ?? ''} before ${before}. It goes on by itself when the cycle ends.`.replace('  ', ' ')
}
