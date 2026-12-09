// Remote check process: the bubblewrap allow-list a candidate command runs in, and how a privileged command is run
// with the candidate masked.
import { hostSettings } from '../../config/host-settings.mjs'
import { quote, unitVariable } from './units.mjs'

/*
 * Remote confinement (the seat-access fence's "Candidate code execution", step
 * 0e; docs/project-infrastructure.md "Confined test drives"). A structured
 * command declares one kind:
 *
 *   kind: candidate   — the WHOLE run text executes in a transient unit as the
 *                       target's unit user (confinement.user), inside a bubblewrap
 *                       allow-list: /usr and /etc read-only, a private /tmp, an
 *                       empty home with only declared toolchain paths, and the
 *                       candidate directory. `network` keeps the host network
 *                       (otherwise PrivateNetwork), `service` leaves the unit
 *                       running (`startedMarker`: startedRule), `join` enters a running candidate service's
 *                       user, mount and network namespaces (its exact fenced
 *                       view; joinPrelude), `unprivilegedPorts` sets
 *                       the port floor inside a private network with a fixed
 *                       engine command.
 *   kind: privileged  — runs as the SSH account with the candidate and control
 *                       directories masked by empty read-only mounts, so it can
 *                       manage units by name and read host logs but cannot read
 *                       or execute any candidate file.
 *
 * Commands without a kind keep today's behaviour (unconfined, labelled so).
 *
 * The unit user and its home come from the project's testDrive.confinement,
 * else from the host settings' testDrive.confinement (withConfinementDefaults).
 * There is no built-in account: a candidate command with neither is refused.
 */
export function withConfinementDefaults (confinement = {}, defaults = hostSettings().testDrive.confinement) {
  return { ...confinement, user: confinement.user ?? defaults.user ?? undefined, home: confinement.home ?? defaults.home ?? undefined }
}

function requireAccount (confinement) {
  if (!confinement.user || !confinement.home) throw new Error('a kind: candidate command needs testDrive.confinement.user and .home, in the project or in the host settings (testDrive.confinement)')
}

export function candidateFence (remoteDir, confinement = {}) {
  requireAccount(confinement)
  const home = confinement.home
  // The private pid namespace (audit I6) is NOT in this list: the launcher
  // adds `--unshare-pid` where the unit user can mount /proc in one (see
  // pidNamespacePrelude). With the host's, candidate code could signal every
  // process of the unit user on staging (the shared instance, the operator's
  // shells, a concurrent check) and read their /proc entries.
  return ['--die-with-parent', '--tmpfs', '/', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/sbin', '/sbin',
    '--ro-bind', '/etc', '/etc', '--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve',
    // /sys read-only: runtimes size themselves from it (mongod's tcmalloc
    // aborts without /sys/devices/system/cpu); it holds no host secrets.
    '--proc', '/proc', '--dev', '/dev', '--ro-bind', '/sys', '/sys', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', home,
    ...(confinement.readOnly ?? []).flatMap((p) => ['--ro-bind-try', p, p]),
    ...(confinement.writable ?? []).flatMap((p) => ['--bind-try', p, p]),
    '--bind', remoteDir, remoteDir, '--chdir', remoteDir]
}

// After nsenter the working directory is set by path, inside the sandbox's
// root: a directory opened before entering would name the host's mount.
const JOINED = 'cd "$DEVPANEL_CANDIDATE_DIR" && exec /bin/sh -c "$1"'

const MASK = 'set -e; for d in "$DEVPANEL_CANDIDATE_DIR" "$DEVPANEL_CANDIDATE_DIR.control"; do mount -t tmpfs -o ro,size=4k,mode=0555 devpanel-mask "$d"; done; cd /; exec /bin/sh -c "$1"'

// systemd expands `$VAR`, `${VAR}` and `$$` in a unit's command line; the
// shell text must reach /bin/sh as written.
export const literal = (value) => quote(String(value).replaceAll('$', '$$$$'))

/*
 * A joining command enters the running service's own user and mount
 * namespaces with nsenter (and its network through JoinsNamespaceOf), so it sees exactly the service's fenced view: the
 * same candidate bind, the same private network, and processes it may inspect
 * (a readiness check proves which pid holds a socket through /proc). The
 * target pid is derived by the launcher, as the SSH account, from systemd —
 * the service unit's main process (bubblewrap) and its sandboxed child —
 * never from anything the candidate wrote. Entering a user namespace grants
 * capabilities in it only until the exec of the unprivileged shell.
 */
const joinPrelude = (unit, user) => `svc=${quote(unit)}
main=$(systemctl "\${manager[@]}" show "$svc" -p MainPID --value)
[[ "$main" =~ ^[1-9][0-9]*$ ]] || { echo "the service to join ($svc) is not running" >&2; exit 1; }
join_pid=$( (cat /proc/"$main"/task/"$main"/children 2>/dev/null || true) | awk '{print $1}')
[[ -n "$join_pid" ]] || join_pid=$( (pgrep -P "$main" || true) | head -n1)
[[ "$join_pid" =~ ^[1-9][0-9]*$ ]] || { echo "the service to join ($svc) has no sandboxed process" >&2; exit 1; }
[[ "$(readlink /proc/"$join_pid"/ns/mnt)" != "$(readlink /proc/self/ns/mnt)" ]] || { echo "the service to join ($svc) is not in a fence" >&2; exit 1; }
# A fence without its own pid namespace (pidNamespacePrelude) shares ours.
pid_ns=--pid
[[ "$(readlink /proc/"$join_pid"/ns/pid)" != "$(readlink /proc/self/ns/pid)" ]] || pid_ns=
# The service's pid namespace may be the manager's (PrivatePIDs=), owned by the
# initial user namespace, which the unit user cannot enter. As root the unit
# enters the mount and pid namespaces directly and becomes the unit user inside
# (capabilities are dropped by the setuid); as the unit user it enters through
# the service's own user namespace as before.
if [[ "$(id -u)" == 0 ]]; then
  join_props=
  join_enter="--mount $pid_ns --setuid $(id -u ${quote(user)}) --setgid $(id -g ${quote(user)})"
else
  join_props=--property=User=${quote(user)}
  join_enter="--user --mount $pid_ns --preserve-credentials"
fi`

/*
 * How the candidate gets a private pid namespace with its own /proc, decided
 * per launch as the SSH account, never by the candidate:
 *   1. bubblewrap's own `--unshare-pid`, where the unit user can mount /proc
 *      in a new pid namespace (a plain host).
 *   2. `PrivatePIDs=` on the unit (systemd >= 257), where the SSH account is
 *      root. Inside systemd-nspawn the container's /proc is overmounted
 *      (kmsg, boot_id, read-only sys), so the kernel refuses an unprivileged
 *      fresh proc mount in a new pid namespace ("mount too revealing") and
 *      bubblewrap fails before the command runs; the service manager, as
 *      container root, can still create the namespace and its /proc, and
 *      bubblewrap then runs inside it without `--unshare-pid`. In an nspawn
 *      container (systemd 259, bubblewrap 0.12) pid 1 inside is then
 *      bubblewrap, exactly as in case 1, so the probe needs no special case.
 *   3. Neither: the fence runs without a pid namespace rather than not at
 *      all; the probe finds the host's pids visible and the check is labelled
 *      remote-unconfined with that reason (P6: label, don't refuse).
 * `$pid_props` goes before the command on the systemd-run line, `$pid_args`
 * to bubblewrap.
 */
export const FENCE_NOTICES = Object.freeze({
  managerPidNamespace: 'fence: private pid namespace created by the service manager (PrivatePIDs=); the unit user cannot mount /proc in one',
  noPidNamespace: 'fence: no private pid namespace here (neither the unit user nor the service manager can provide one); running without it'
})

const pidNamespacePrelude = (user) => `pid_args=--unshare-pid
pid_props=
pid_test=(/usr/bin/bwrap --die-with-parent --unshare-pid --tmpfs / --ro-bind /usr /usr --symlink usr/lib64 /lib64 --symlink usr/bin /bin --proc /proc -- /bin/true)
if [[ "$(id -u)" == 0 ]]; then pid_test=(runuser -u ${quote(user)} -- "\${pid_test[@]}"); fi
if ! "\${pid_test[@]}" 2>/dev/null; then
  pid_args=
  if [[ "$(id -u)" == 0 ]] && systemd-run --quiet --wait --pipe --collect --property=PrivatePIDs=yes --property=User=${quote(user)} -- /bin/true 2>/dev/null; then
    pid_props=--property=PrivatePIDs=yes
    echo ${quote(FENCE_NOTICES.managerPidNamespace)} >&2
  else
    echo ${quote(FENCE_NOTICES.noPidNamespace)} >&2
  fi
fi`

export function execution (remoteDir, command, { units = {}, confinement = {}, runId = null } = {}) {
  const env = [`--setenv=DEVPANEL_CANDIDATE_DIR=${remoteDir}`, ...(runId ? [`--setenv=DEVPANEL_RUN_ID=${runId}`] : []), ...Object.entries(units).map(([id, unit]) => `--setenv=${unitVariable(id)}=${unit}`)]
  if (command.kind === 'candidate') {
    requireAccount(confinement)
    const { user, home } = confinement
    const base = ['--property=NoNewPrivileges=yes', `--property=WorkingDirectory=${remoteDir}`,
      `--setenv=HOME=${home}`, '--setenv=PATH=/usr/local/bin:/usr/bin:/bin', ...env]
    if (command.join) {
      // The network comes from systemd (the unit is placed in the service's
      // private network before it starts); the fence view from nsenter. A
      // network namespace owned by the host cannot be entered from inside
      // the sandbox's user namespace. Who runs the unit ($join_props) and how
      // it enters ($join_enter) are decided in the prelude.
      return { prelude: joinPrelude(units[command.join], user), properties: [...base, '--property=PrivateNetwork=yes', `--property=JoinsNamespaceOf=${units[command.join]}.service`],
        argv: `$join_props /usr/bin/nsenter --target "$join_pid" $join_enter --root -- /bin/sh -c ${literal(JOINED)} devpanel-join ${literal(command.run)}` }
    }
    const privateNet = !command.network
    const properties = [`--property=User=${user}`, ...base, ...(privateNet ? ['--property=PrivateNetwork=yes'] : []),
      ...(command.unprivilegedPorts && privateNet ? ['--property=ExecStartPre=+/usr/sbin/sysctl -q -w net.ipv4.ip_unprivileged_port_start=0'] : [])]
    return { prelude: pidNamespacePrelude(user), properties, argv: `$pid_props /usr/bin/bwrap $pid_args ${candidateFence(remoteDir, confinement).map(literal).join(' ')} -- /bin/sh -c ${literal(command.run)}` }
  }
  if (command.kind === 'privileged') {
    return { properties: ['--property=WorkingDirectory=/', ...env], argv: `/usr/bin/unshare --mount --propagation private -- /bin/sh -c ${literal(MASK)} devpanel-privileged ${literal(command.run)}` }
  }
  return { properties: [`--property=WorkingDirectory=${remoteDir}`, ...env], argv: `/bin/sh -c ${literal(command.run)}` }
}
