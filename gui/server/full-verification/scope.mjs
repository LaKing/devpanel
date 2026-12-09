// What a full verification cycle verifies: its scope of projects and stages, the hosts it protects, and how an
// entry's verdict is derived.
import { loadConfig } from '../config/load.mjs'
import { hostConfigSelection } from '../config/host-config.mjs'
import { releasePlan, TARGET_MISSING } from '../config/release-plan.mjs'
import { projectInfrastructure } from '../infrastructure.mjs'
import { poolIdOf, poolMembers } from '../runtime/module-pool.mjs'
import { projectDiscovery, projectsRoot, readProjectDirs } from '../project-path.mjs'
import { plural } from './report.mjs'

/** The zone's local wall-clock parts of an instant. */
function localParts (ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]))
  return parts
}

/** What a bounded wait answers when its bound came first. */
export const TIMED_OUT = Symbol('timed-out')

/** YYYY-MM-DD in the zone. */
export function localDate (ms, timeZone) {
  const p = localParts(ms, timeZone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/**
 * What a project is to the cycle: a stage to release to, a stage verified on a dynamic
 * instance of the cycle's own (`mode: 'instance'`, its staging declares
 * testDrive.modules.instance), or verified through its instances.
 */
export function stageOf (project, infra) {
  if (!infra) return { project, stage: null, verifiedThrough: 'instances', reason: 'the project has no infrastructure' }
  if (infra.staging?.fullVerification === 'instances') return { project, stage: infra.staging.id, verifiedThrough: 'instances', reason: 'its staging declares fullVerification: instances' }
  const host = infra.staging.ssh?.hostRef ?? infra.staging.id
  return infra.testDrive?.modules?.instance ? { project, stage: infra.staging.id, host, mode: 'instance' } : { project, stage: infra.staging.id, host }
}

/**
 * The projects a cycle verifies, and so the only ones its freeze holds (supervisor.freeze): every project with a stage
 * the cycle drives (infrastructure.staging, not declared verified through its instances, not refused up front by the
 * configuration: HOST_HAS_INSTANCES, FULL_SUITE_UNDECLARED, a release stage without a staging release target), and
 * the whole module pool
 * of each (its framework, resolved through poolIdOf, and every instance naming it). A pool with no driven stage (an
 * instances-only framework whose members have no staging) is not verified, so it is not in the scope.
 * `infras` maps project -> infrastructure (null: none, {error}: invalid), `config` the projects' configuration
 * (null: pools unknown). Sorted ids.
 */
export function cycleScope ({ infras, config }) {
  const scope = new Set()
  // A stage refused up front (a release to a host with dynamic instances, an instance stage without a full suite) verifies
  // nothing: it neither enters the scope nor brings its pool in (verifiable, the delivery trigger's own predicate).
  const hosts = protectedHosts(new Map([...infras].filter(([, infra]) => !infra?.error)))
  for (const [id, infra] of infras) {
    if (!infra?.staging || infra.error) continue
    const stage = stageOf(id, infra)
    if (!verifiable(stage, infra, hosts)) continue
    // A release stage with no configured staging release target is refused by the Deployment resolution
    // (TARGET_MISSING): the same release-plan check, on the same reading, keeps it and its pool out.
    if (stage.mode !== 'instance' && targetMissing(infra)) continue
    scope.add(id)
    const pool = config ? poolIdOf(id, config) : null
    if (!pool) continue
    scope.add(pool)
    for (const member of poolMembers(pool, config)) scope.add(member)
  }
  return [...scope].sort()
}

/**
 * Everything a cycle decides from, read once and together: the project listing (project-path.mjs readProjectDirs,
 * uncached), one load of the configuration in the host-config directory chosen now (hostConfigSelection), each listed
 * project's infrastructure from that same load, and every read that failed for another reason than absence
 * (`unreadable`: [{path, code}]), which refuses the cycle. A project file that loads but fails its schema is kept as
 * `{ error }` (a red INFRASTRUCTURE_INVALID entry), as before.
 */
export async function readCycleConfig ({ root, projectsDir = projectsRoot(), discovery = projectDiscovery(), env = process.env, load = loadConfig } = {}) {
  const listing = await readProjectDirs(projectsDir, discovery)
  const selection = hostConfigSelection({ root, env })
  const config = await load({ root, hostDir: selection.dir })
  const infras = new Map()
  for (const { id } of listing.projects) infras.set(id, await projectInfrastructure(id, { config }).catch((error) => ({ error: error.message })))
  const unreadable = [...listing.unreadable, ...selection.unreadable, ...(config.unreadable ?? []).filter((u) => u.category === 'projects').map((u) => ({ path: u.dir, code: u.code }))]
  return { projects: listing.projects.map((p) => p.id), infras, config: config.projects, unreadable }
}

/** Whether a release stage has no configured staging release target (the Deployment resolution's TARGET_MISSING). */
export const targetMissing = (infra) => releasePlan({ tactic: 'deployment', infrastructure: infra, runOptions: { environment: 'staging' } }).blockers.some((b) => b.reason === TARGET_MISSING)

/** The refusal of a cycle whose scope cannot be decided: nothing is frozen, nothing recorded. */
export const scopeUnreadable = (unreadable) => Object.assign(new Error(`the full verification cannot decide which projects it verifies, so it does not start: ${unreadable.map((u) => u.message ?? `${u.path} could not be read (${u.code ?? 'error'})`).join('; ')}`), { status: 503, code: 'FULL_VERIFICATION_SCOPE_UNREADABLE', unreadable })

/**
 * The staging hosts that have dynamic instances, each with the projects that declare them: no cycle releases there.
 * Read from every project's infrastructure (project -> infra), a project verified through its instances included:
 * its declaration makes the host's base instance people's as much as any other's.
 */
export function protectedHosts (infras) {
  const hosts = new Map()
  for (const [project, infra] of infras) {
    if (!infra?.staging || !infra.testDrive?.modules?.instance) continue
    const host = infra.staging.ssh?.hostRef ?? infra.staging.id
    hosts.set(host, [...(hosts.get(host) ?? []), project])
  }
  return hosts
}

/** The refusal of a release to a host with dynamic instances, or null. */
export const hostRefusal = (entry, hosts) => entry.mode !== 'instance' && hosts.has(entry.host)
  ? { code: 'HOST_HAS_INSTANCES', message: `${entry.host} has dynamic stage instances (declared by ${hosts.get(entry.host).join(', ')}); its base instance is never released to, loaded into or restarted. Declare testDrive.modules.instance with a fullSuite for ${entry.project}.` }
  : null

/** Whether an entry can be verified at all, so its deliveries may start a cycle (verification-trigger.mjs). */
export const verifiable = (entry, infra, hosts) => Boolean(entry.stage && !entry.verifiedThrough && !hostRefusal(entry, hosts) && (entry.mode !== 'instance' || infra?.testDrive?.modules?.instance?.fullSuite))

/**
 * The verdict of a framework entry derived from instance entries: green only when every one is green, settled, ran
 * its whole suite and established coverage; else red, each one that is not named with why.
 */
export function derivedVerdict (sources) {
  const red = []
  for (const s of sources) {
    const reason = s.state === 'refused' ? `refused${s.refusal ? `: ${s.refusal.code ? `${s.refusal.code}: ` : ''}${s.refusal.message}` : ''}`
      : s.state === 'interrupted' ? 'interrupted'
        : s.state !== 'settled' ? `not settled (${s.state ?? 'pending'})`
          : s.verdict === 'incomplete' ? `incomplete${s.incomplete ? `: ${s.incomplete.reason}` : ''}`
            : s.verdict !== 'green' ? `red${s.check?.failingTests?.length ? ` on ${s.check.failingTests.length} failing ${plural(s.check.failingTests.length, 'test', 'tests')}` : ''}`
              : !s.suiteRan ? 'its whole suite did not run'
                : s.coverageEstablished !== true ? 'its coverage is not established'
                  : null
    if (reason) red.push({ project: s.project, verdict: s.verdict ?? null, state: s.state ?? null, reason })
  }
  return { verdict: sources.length && !red.length ? 'green' : 'red', red }
}

/**
 * A run id for one cycle drive: names the snapshot ref, the drive's directory, its instance slot's owner and its
 * DEVPANEL_RUN_ID. The instance itself is named apart and shorter (instance-drive.mjs cycleInstanceName): this id
 * is on records and refs of earlier cycles that recover() and the coverage readers match by it, so it stays.
 */
export const driveIdOf = (cycleId, project) => `fv-${String(cycleId).replace(/[^A-Za-z0-9]+/g, '-')}-${String(project).replace(/[^A-Za-z0-9]+/g, '-')}`.toLowerCase()
