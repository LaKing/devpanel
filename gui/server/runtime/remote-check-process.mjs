import path from 'node:path'
import { quote, bash, manager, unitName } from './remote-check-process/units.mjs'
import { execution } from './remote-check-process/confinement.mjs'
export { unitName, controlDir, unitVariable } from './remote-check-process/units.mjs'
export { withConfinementDefaults, candidateFence, FENCE_NOTICES } from './remote-check-process/confinement.mjs'
export { stopRemoteCommands, expiryUnit, stopNamedUnits, readServiceIdentity, armInstanceExpiry, discardInstanceCommand, claimInstance, reopenInstance } from './remote-check-process/instances.mjs'

/*
 * The started rule (docs/project-infrastructure.md "When a service counts as
 * started"): systemd-run returns once the unit is up, which says nothing about
 * what the service has written. A service declaring `startedMarker` counts as
 * started only when its unit is active and that file, relative to the candidate
 * directory, exists; the start command fails, naming the marker and the bound,
 * when the unit ends first or the bound passes. Read by the launcher as the SSH
 * account: the fence binds the candidate directory at the same path. A link is
 * not a marker, and one the candidate already holds would prove nothing.
 */
export const DEFAULT_STARTED_TIMEOUT_SECONDS = 120
const declaresStarted = (command) => command.kind === 'candidate' && command.service === true && Boolean(command.startedMarker)

// What the launcher's own waits can take before the unit is up: the launch lock
// and the registration loop, 30 s each.
const LAUNCH_ALLOWANCE_SECONDS = 60

/**
 * How long the engine lets a command's launcher run. `timeoutSeconds` covers the
 * launch; the marker's bound comes on top, so the launcher always gets to say why
 * a service did not start instead of being killed in silence.
 */
export function commandTimeoutSeconds (command) {
  const timeout = command.timeoutSeconds ?? 900
  return declaresStarted(command) ? timeout + Number(command.startedTimeoutSeconds ?? DEFAULT_STARTED_TIMEOUT_SECONDS) + LAUNCH_ALLOWANCE_SECONDS : timeout
}

function startedRule (remoteDir, command, unit) {
  const file = quote(`${remoteDir}/${command.startedMarker}`)
  const bound = Number(command.startedTimeoutSeconds ?? DEFAULT_STARTED_TIMEOUT_SECONDS)
  const notStarted = `devpanel-started: service ${command.id} did not start: `
  const marker = `marker ${command.startedMarker}`
  return {
    before: `if [[ -e ${file} || -L ${file} ]]; then
  echo ${quote(`${notStarted}${marker} already exists before the start, so it cannot show the service wrote it (bound ${bound} s not waited)`)} >&2
  exit 1
fi`,
    // From the moment the unit is up. Nanoseconds: bash's SECONDS is whole seconds.
    after: `deadline=$(($(date +%s%N)+${bound}000000000))
while :; do
  state=$(systemctl "\${manager[@]}" show ${quote(unit)} -p ActiveState --value) || state=unreadable
  seen=missing
  if [[ -f ${file} && ! -L ${file} ]]; then seen=present; fi
  if [[ "$state" == active && "$seen" == present ]]; then break; fi
  if [[ "$state" == inactive || "$state" == failed ]]; then
    echo ${quote(`${notStarted}its unit is `)}"$state"${quote(` and ${marker} is `)}"$seen"${quote(` (bound ${bound} s)`)} >&2
    exit 1
  fi
  if (($(date +%s%N) >= deadline)); then
    echo ${quote(`${notStarted}${marker} is `)}"$seen"${quote(` after the bound of ${bound} s and its unit is `)}"$state" >&2
    exit 1
  fi
  sleep 0.2
done`
  }
}

// A cgroup, not the SSH connection, owns each remote command. A launch lock
// closes the cancel-before-registration race. A retained cancel marker prevents
// a delayed original shell from starting work after cancellation was confirmed.
export function managedRemoteCommand (remoteDir, command, finalizer = false, options = {}) {
  const unit = unitName(remoteDir, command.id)
  const control = options.control ?? remoteDir
  const service = command.kind === 'candidate' && command.service === true
  const { properties, argv, prelude = ':' } = execution(remoteDir, command, options)
  const started = declaresStarted(command) ? startedRule(remoteDir, command, unit) : { before: ':', after: ':' }
  // A smoke that may be continued (`keepSeconds`) outlives its keep window, so a
  // claim within it leaves the service at least what a fresh drive has after the
  // same commands; a running unit's limit is not extended.
  const lifetime = service ? Number(command.lifetimeSeconds ?? 1800) + Number(options.keepSeconds ?? 0) : Number(command.timeoutSeconds ?? 900)
  return bash(`set -euo pipefail
${manager}
exec 9>${quote(control + '/.launch.lock')}
flock -w 30 9
${finalizer ? ':' : `test ! -e ${quote(control + '/.cancelled')}`}
test ! -e ${quote(control + '/.registration-uncertain')}
${prelude}
${started.before}
printf '%s\\n' ${quote(unit)} >> ${quote(control + (service ? '/.services' : '/.units'))}
# Durable uncertainty precedes submission: an SSH disconnect may kill this
# launcher while the manager is still registering its request.
: > ${quote(control + '/.registration-uncertain')}
systemd-run "\${manager[@]}" --no-ask-password ${service ? '' : '--wait --pipe '}--collect --unit=${quote(unit)} --property=KillMode=control-group --property=TimeoutStopSec=5s --property=RuntimeMaxSec=${lifetime}s ${properties.map(quote).join(' ')} ${argv} 9>&- &
client=$!
# The manager must register the unit before a canceller can acquire our lock.
for ((tries=0;tries<300;tries++)); do
  state=$(systemctl "\${manager[@]}" show ${quote(unit)} -p LoadState --value)
  [[ "$state" != not-found ]] && break
  kill -0 "$client" 2>/dev/null || break
  sleep 0.1
done
if [[ "$state" == not-found ]] && kill -0 "$client" 2>/dev/null; then
  # Leave the lock held until this launcher exits; cancellation cannot claim
  # success while a request of uncertain registration could still start work.
  : > ${quote(control + '/.registration-uncertain')}
  kill "$client" 2>/dev/null || true
  wait "$client" || true
  exit 75
fi
if [[ "$state" != not-found ]]; then
  rm ${quote(control + '/.registration-uncertain')}
else
  # A fast successful command may already have been collected. Only successful
  # completion is enough to clear uncertainty without observing registration.
  if wait "$client"; then
    rm ${quote(control + '/.registration-uncertain')}
    flock -u 9
    ${started.after}
    exit 0
  else
    exit $?
  fi
fi
flock -u 9
wait "$client"
${started.after}`)
}

/**
 * The confinement probe (0e): an engine-owned candidate command and an
 * engine-owned privileged command, run before the target's own commands. The
 * candidate one must find nothing of the host outside its allow-list; the
 * privileged one must find the candidate directory empty.
 *
 * `binds` are the confinement's declared readOnly/writable paths. One that
 * lies INSIDE a canary (e.g. a cache under the project root) is expected: the
 * canary may then hold only that bind and the empty directories bubblewrap
 * made to reach it, and anything else visible in it still fails. A bind that
 * IS a canary or contains one exposes it whole and fails, as does a bind that
 * is not spelled canonically (its prefixes would not mean what they say).
 */
export function probeCommands (projectRoot, home, binds = []) {
  const canaries = ['/root', '/srv', '/home', '/opt', '/var/lib', '/var/log', `${home}/.ssh`, ...(projectRoot ? [projectRoot] : [])]
  const canonical = (p) => p.startsWith('/') && p.length > 1 && p.slice(1).split('/').every((s) => s && s !== '.' && s !== '..')
  const under = (p, dir) => p.startsWith(dir + '/')
  const checks = canaries.map((c) => {
    if (binds.some((b) => b === c || under(c, b))) return `echo ${quote(`VISIBLE ${c} (bound whole by the confinement)`)}; status=1`
    const inside = binds.filter((b) => under(b, c))
    if (!inside.length) {
      return c === '/srv'
        ? 'n=$(ls -A /srv | grep -v "^$(basename "$DEVPANEL_CANDIDATE_DIR")$" | wc -l); [ "$n" -eq 0 ] || { echo "VISIBLE /srv entries: $n"; status=1; }'
        : `if [ -e ${quote(c)} ]; then echo ${quote(`VISIBLE ${c}`)}; status=1; fi`
    }
    // The canary itself and every directory on the way to a bind are allowed.
    const allowed = new Set([c])
    for (const b of inside) for (let p = path.posix.dirname(b); under(p, c); p = path.posix.dirname(p)) allowed.add(p)
    const prune = [...inside.map((b) => `-path ${quote(b)}`), ...(c === '/srv' ? ['-path "$DEVPANEL_CANDIDATE_DIR"'] : [])].join(' -o ')
    return `if [ -e ${quote(c)} ]; then v=$(find ${quote(c)} \\( ${prune} \\) -prune -o -print 2>&1 | while IFS= read -r p; do case "$p" in ${[...allowed].map(quote).join('|')}) ;; *) echo "$p" ;; esac; done); [ -z "$v" ] || { echo "$v" | sed 's/^/VISIBLE /'; status=1; }; fi`
  })
  return [
    { id: 'devpanel-probe-candidate', kind: 'candidate', timeoutSeconds: 60, run: [
      'status=0',
      ...binds.filter((b) => !canonical(b)).map((b) => `echo ${quote(`NONCANONICAL-BIND ${b}`)}; status=1`),
      ...checks,
      'if [ -e "$DEVPANEL_CANDIDATE_DIR.control" ]; then echo "VISIBLE control"; status=1; fi',
      '( : > "$DEVPANEL_CANDIDATE_DIR/.devpanel-probe" ) 2>/dev/null && rm -f "$DEVPANEL_CANDIDATE_DIR/.devpanel-probe" || { echo "CANDIDATE-NOT-WRITABLE"; status=1; }',
      '( : > /usr/.devpanel-probe ) 2>/dev/null && { echo "USR-WRITABLE"; status=1; }',
      '[ "$(id -u)" != 0 ] || { echo "RUNS-AS-ROOT"; status=1; }',
      // Pid 1 inside a private pid namespace is bubblewrap itself; the host's
      // init would mean every process of the unit user is in reach.
      '[ "$(cat /proc/1/comm 2>/dev/null)" = bwrap ] || { echo "HOST-PIDS-VISIBLE ($(cat /proc/1/comm 2>/dev/null))"; status=1; }',
      'exit $status'].join('\n') },
    { id: 'devpanel-probe-privileged', kind: 'privileged', timeoutSeconds: 60, run: [
      'n=$(ls -A "$DEVPANEL_CANDIDATE_DIR" | wc -l); [ "$n" -eq 0 ] || { echo "CANDIDATE-VISIBLE ($n entries)"; exit 1; }',
      '( : > "$DEVPANEL_CANDIDATE_DIR/x" ) 2>/dev/null && { echo "MASK-WRITABLE"; exit 1; }',
      'exit 0'].join('\n') }
  ]
}

/** The level a target's command list can claim, before its probe result. */
export function confinementLevel (target) {
  const all = [...(target.commands ?? []), ...(target.finallyCommands ?? [])]
  if (all.length && all.every((c) => c.kind === 'candidate' || c.kind === 'privileged')) return 'structured'
  if (all.length && all.every((c) => c.kind === 'candidate' || c.kind === 'privileged' || c.candidate === 'attested')) return 'remote-attested'
  return 'remote-unconfined'
}
