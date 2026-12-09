// Project infrastructure: what is wrong with the commands of a confined test drive.

/**
 * The structural rules of confined commands (0e) the schema cannot say:
 * candidate options only on candidate commands, a join names an EARLIER
 * candidate service in a private network, and a target is either wholly
 * structured or wholly unconfined (a mix would label a run by its weakest
 * command anyway, and hides which one it is).
 */
export function confinedCommandErrors (testDrive) {
  const errors = []
  const all = [...(testDrive.commands ?? []), ...(testDrive.finallyCommands ?? [])]
  const kinded = all.filter(c => c.kind)
  if (kinded.length && kinded.length !== all.length) errors.push(`testDrive mixes confined and unconfined commands (${all.filter(c => !c.kind).map(c => c.id).join(', ')} without a kind)`)
  const seen = new Map()
  for (const c of all) {
    if (/^devpanel-probe-/.test(c.id ?? '')) errors.push(`${c.id}: the devpanel-probe- prefix is reserved for the engine's confinement probe`)
    const options = ['network', 'service', 'join', 'unprivilegedPorts', 'lifetimeSeconds', 'startedMarker', 'startedTimeoutSeconds'].filter(k => c[k] !== undefined && c[k] !== false)
    if (c.kind !== 'candidate' && options.length) errors.push(`${c.id}: ${options.join(', ')} apply to kind: candidate only`)
    if (c.join) {
      const target = seen.get(c.join)
      if (!target || target.kind !== 'candidate' || target.service !== true || target.network) errors.push(`${c.id}: join must name an earlier candidate service without network (${c.join})`)
      if (c.network) errors.push(`${c.id}: a joining command shares the service's private network; network cannot be set`)
    }
    if (c.startedMarker !== undefined && c.service !== true) errors.push(`${c.id}: startedMarker applies to a service: true command`)
    if (c.startedTimeoutSeconds !== undefined && c.startedMarker === undefined) errors.push(`${c.id}: startedTimeoutSeconds bounds a startedMarker, and none is declared`)
    if (c.unprivilegedPorts && c.network) errors.push(`${c.id}: unprivilegedPorts needs a private network`)
    seen.set(c.id, c)
  }
  if (kinded.length === 0 && testDrive.confinement) errors.push('testDrive.confinement is set but no command declares a kind')
  return errors
}
