// Both issue runs and deployment runs select steps by number. An in-flight
// step has only an invocation ID until the next run snapshot records it.
export function selectedStep (run, pick) {
  if (!run || pick == null) return null
  if (typeof pick !== 'string' || !pick.startsWith('live:')) {
    return run.timeline?.find(t => t.number === pick) ?? null
  }
  const id = pick.slice(5)
  const active = run.active?.find(a => a.invocationId === id)
  if (!active) return run.timeline?.find(t => t.invocationId === id) ?? null
  const participant = run.participants?.[active.role]
  return { ...active, live: true, participant, session: participant?.session }
}
