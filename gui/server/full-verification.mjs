import fs from 'node:fs/promises'
import { renameSync, rmSync } from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'

import { systemClock } from './runtime/clock.mjs'
import { hostSettings } from './config/host-settings.mjs'
import { loadConfig, resolvePlaybook } from './config/load.mjs'
import { hostConfigSelection } from './config/host-config.mjs'
import { releasePlan, TARGET_MISSING } from './config/release-plan.mjs'
import { projectInfrastructure } from './infrastructure.mjs'
import { writeJson } from './runtime/persistence.mjs'
import { stagedReleasePassed } from './runtime/run-result.mjs'
import { failureFingerprints, selftestReport } from './runtime/baseline-failures.mjs'
import { poolIdOf, poolMembers } from './runtime/module-pool.mjs'
import { startProjectAction } from './project-actions.mjs'
import { projectDiscovery, projectPath, projectsRoot, readProjectDirs, resolveProjectPath } from './project-path.mjs'
import { cycleRecords, driveFiles, DRIVE_DIR, fullTierRanOf, fullVerificationDrive, instanceCycleTarget, notOnInstanceOf, readReports, suiteRanOf } from './runtime/full-verification-drive.mjs'
import { flakyHistoryLines, judgeRerun, rerunCommands, rerunPlan, rerunSettings, RERUN_DIR } from './runtime/full-verification-rerun.mjs'
import { fill, cycleInstanceName } from './runtime/instance-drive.mjs'
import { runChecks } from './runtime/checks.mjs'
import { recordDrive } from './runtime/selftest-history.mjs'
import { destroyRunInstances } from './runtime/stage-instances.mjs'
import { gitWorktreeProvider } from './runtime/launch.mjs'
import { gitStoreDir } from './runtime/git-store.mjs'
import { resolveDriveHost } from './runtime/drive-slots.mjs'
import { snapshotRepositories } from './runtime/source-lock.mjs'
import { commitDeliveries, COVERAGE_BASELINE, cycleSnapshotCoverage, deliveriesOf as projectDeliveries, NOT_MATERIALIZED } from './staging-coverage.mjs'
import { deliveryCounts } from './verification-trigger.mjs'
import { CHANGE_PATHS, checkoutsOf, committedBeyond, followedViews, forgetRef, MOTION_WINDOW_MS, motionOf, movingPaths, rangeCommits, readCheckouts, readGit, SHOWN_PATHS, snapshotCheckouts, snapshotDiff, snapshotRecord, stepCommits, testedViews, treeReader, viewReader } from './runtime/full-verification-snapshot.mjs'

/*
 * The full verification (docs/tactical-playbooks.md "Full verification cycles",
 * execution-contract.md "Full verification freeze").
 *
 * A cycle starts only as a Full verification playbook run (full-verification-run.mjs): startCycle refuses
 * without the run it belongs to. The entrances that start that run are POST /api/verification/start (the
 * dashboard's button), the delivery check below once `fullVerification.afterDeliveries` deliveries happened on
 * one stage (verification-trigger.mjs; 0 turns it off, and the engine then never starts a cycle on its own),
 * the top-level supervisor's start_verification and an issue's start dialog. The host settings'
 * `fullVerification.at` starts nothing any more; its `timeZone` still dates the record. A cycle:
 *   1. decides its scope from one reading of the configuration (readCycleConfig, cycleScope:
 *      the projects with infrastructure.staging and their whole module pools; a listing or
 *      configuration it cannot read refuses the cycle, FULL_VERIFICATION_SCOPE_UNREADABLE,
 *      before anything is frozen) and closes admission for the writing runs of those projects
 *      (supervisor.freeze): none starts, continues or delivers, and every live one pauses at
 *      its next step boundary as `full-verification`; read-only runs (no delivery, no release,
 *      not in place) go on, and a run of a project outside the scope is never touched;
 *   2. waits until no writing run or delivery of the scope is left in this process (supervisor.busy);
 *   3. verifies every configured stage, one at a time per staging host and hosts side by
 *      side, against the previous green cycle of the same mode
 *      (runtime/full-verification-drive.mjs):
 *      - on a stage host with dynamic instances (a project there declares
 *        `testDrive.modules.instance`) it starts no run: it snapshots the development
 *        checkout, drives `modules.instance.fullSuite` on an instance of its own (counted
 *        against testDrive.maxInstances, waited for), keeps what the instance produced
 *        under issues/.verification/<date>/<cycle id>/<project>/ and destroys it however
 *        the drive ends. When the suite failed on named tests alone, each failed test runs
 *        again alone on that instance before it is destroyed (runtime/full-verification-rerun.mjs):
 *        one that passes alone is flaky (recorded, in the selftest history, the event and an
 *        issue) and does not make the entry red. Nothing is ever released to, loaded into or restarted on the base
 *        instance of such a host: a project there without an instance is refused
 *        (HOST_HAS_INSTANCES), one without a full suite too (FULL_SUITE_UNDECLARED);
 *      - elsewhere it starts one Deployment run (environment staging, `fullVerification`)
 *        in the project's run home issues/<project>/.verification-<date>/, which releases
 *        the development checkout as it stands and drives the full check tier on it;
 *      a project with no infrastructure, or whose staging declares
 *      `fullVerification: instances`, is recorded as verified through its instances.
 *      A framework (a project others name with `framework:`) one of whose pool instances is
 *      driven in the cycle waits for them; when an instance entry's snapshot materialized
 *      its checkout it gets no drive of its own and its entry is derived from those entries
 *      (deriveEntry: `mode: 'derived'`, green only when every one is green, settled, ran its
 *      whole suite and established coverage; its deliveries read through their copies of it),
 *      otherwise it is driven as any other;
 *      Each entry records the delivered runs its snapshot covered;
 *      Each entry records whether its checkouts were moving around the snapshot
 *      (snapshotMotion, snapshotDuringEdits; information, no verdict reads it);
 *   4. waits until those runs settle and handles the outcome while admission is still
 *      closed: every stage green, each green entry's checkouts are snapshotted again and
 *      compared with what it tested; a pool any of whose checkouts moved runs no
 *      checkpoint (outcome.bump.withheld, outcome.committed false). Otherwise each
 *      framework's `checkpoint` runs with --minor and then each instance's `checkpoint`
 *      (runtime/module-pool.mjs poolMembers order), stopping at the first that fails, and
 *      every attempt's commit is compared with the tested bytes (step.afterCommit,
 *      outcome.bump.untestedCommitted; reported, never reverted); any stage red, no action
 *      runs and one issue opens per red project with its failing tests and their excerpts;
 *      Before the outcome it records what changed since the last verification (cycleChanges, `record.changes`): per
 *      checkout it snapshotted, the commits since the previous cycle's snapshot, each attributed to a cycle checkpoint,
 *      delivered runs (by content) or by hand, the deliveries the last verification did not test and the uncommitted
 *      paths. Information only, bounded by `changesMs` on its own: it never interrupts the cycle or delays the outcome
 *      further, and nothing it records decides anything. A red issue quotes it after its failing tests;
 *   5. opens admission and resumes the runs it paused;
 *   6. writes issues/.verification/<date>/cycle.json at every step, and tells the
 *      top-level supervisor (`onEnded`) the outcome and where the evidence is. The cycle
 *      resolves no issue.
 */

export const HOUR = 60 * 60 * 1000
/** Failing tests shown in a red issue's body; every one is in its failing-tests attachment. */
export const SHOWN_FAILURES = 30
/** How long the change list may take before the cycle goes on to its outcome without it (`changes.error`). */
export const CHANGES_MS = 120_000
/** What the change list cannot see, stated on every record that holds one (execution-contract.md "Full verification freeze"). */
export const CHANGE_LIMITS = [
  'A commit is read against the previous cycle\'s snapshot HEAD, not its tested tree: hand-made content that was already uncommitted (and so tested) at the previous snapshot reads as by hand once someone commits it.',
  'A delivery from before the previous snapshot that the previous cycle read as indeterminate (not covered) is not listed as delivered; a commit of the range that carries it still names it.',
  'A delivery whose bytes are not on record (mode-only change, landed with hand changes, unreadable patch) is never attributed: its paths read as by hand.'
]
const EXCERPT_CHARS = 2000
const STACK_LINES = 20
const LIVE = ['pending', 'preflighting', 'running', 'stopping']
const SETTLED_CYCLE = ['ended', 'interrupted', 'failed']

/** The zone's local wall-clock parts of an instant. */
function localParts (ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]))
  return parts
}

/** YYYY-MM-DD in the zone. */
/** What a bounded wait answers when its bound came first. */
const TIMED_OUT = Symbol('timed-out')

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
const targetMissing = (infra) => releasePlan({ tactic: 'deployment', infrastructure: infra, runOptions: { environment: 'staging' } }).blockers.some((b) => b.reason === TARGET_MISSING)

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
const hostRefusal = (entry, hosts) => entry.mode !== 'instance' && hosts.has(entry.host)
  ? { code: 'HOST_HAS_INSTANCES', message: `${entry.host} has dynamic stage instances (declared by ${hosts.get(entry.host).join(', ')}); its base instance is never released to, loaded into or restarted. Declare testDrive.modules.instance with a fullSuite for ${entry.project}.` }
  : null

/** Whether an entry can be verified at all, so its deliveries may start a cycle (verification-trigger.mjs). */
const verifiable = (entry, infra, hosts) => Boolean(entry.stage && !entry.verifiedThrough && !hostRefusal(entry, hosts) && (entry.mode !== 'instance' || infra?.testDrive?.modules?.instance?.fullSuite))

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

/**
 * The failing tests of a stage's full check, each with its basis: a failure the previous green
 * drive does not have (`new`), a failure no comparison could judge (`unjudged`: no or an incomplete
 * baseline; for a failed command, the failures its own output names, `parsed` from
 * baseline-failures.mjs failureFingerprints), or a failed required command nothing narrower names
 * (`command`). Unstable failures are ignored by the gate and are not listed.
 */
export function failingTestsOf (check, parsed = []) {
  const out = []
  const seen = new Set()
  const add = ({ command, test, message = null, context = null }, basis) => {
    const key = `${command}\u0000${test}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ command, test, basis, ...(message ? { message } : {}), ...(context ? { context } : {}) })
  }
  const namedIn = (command) => parsed.filter((f) => f.command === command && f.test && f.test !== '(command)')
  // Named failures from a command's own output always take precedence over a whole-command entry, whatever
  // the comparison said ('passes on the base', a timeout, an exit code that differs): its reason stays as context.
  const addNamedFirst = (f, basis) => {
    const named = f.test === '(command)' ? namedIn(f.command) : []
    if (named.length) named.forEach((n) => add({ ...n, context: f.message }, basis))
    else add(f, basis)
  }
  for (const f of check?.selftest?.newFailures ?? []) add(f, 'new')
  // Failed here and passed only alone in the previous green cycle (full-verification-drive.mjs): never inherited.
  for (const f of check?.flakyAgain ?? []) add(f, 'flaky-again')
  for (const f of check?.selftest?.unjudged ?? []) add(f, 'unjudged')
  for (const f of check?.failures?.newFailures ?? []) addNamedFirst(f, 'new')
  if (check?.result?.result === 'failed' && check.gating !== 'passed') {
    // A failed command no comparison named (no baseline, an unreadable or differing base): what its output names, else the command.
    for (const c of (check.result.commands ?? []).filter((c) => c.required !== false && !c.passed && !out.some((f) => f.command === c.id))) {
      const named = namedIn(c.id)
      if (named.length) named.forEach((f) => add(f, 'unjudged'))
      else add({ command: c.id, test: '(command)', message: `exit ${c.exitCode ?? c.signal ?? 'none'}${c.timedOut ? ' (timed out)' : ''}` }, 'command')
    }
  }
  return out
}

/** The failed entry of a named test in a selftest report (the walk selftestStates makes). */
function reportEntry (report, test) {
  let found = null
  const walk = (o) => {
    if (found) return
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (o.test === test && !o.skipped && (o.error || o.stack)) { found = o; return }
    Object.values(o).forEach(walk)
  }
  walk(report)
  return found
}

const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))

/**
 * A failing test's excerpt: its own selftest-report entry (error and the start of its stack),
 * else the lines around its name in the command's log, else the command's stderr tail.
 */
export async function excerptOf ({ runDir, dir, command, test, commands = [] }) {
  const base = path.join(runDir ?? '', dir ?? '')
  const clip = (text, source) => ({ source, text: text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}\n… (excerpt cut at ${EXCERPT_CHARS} characters; the whole log is ${path.join(dir ?? '', `${command}.log`)} in the run directory)` : text })
  const read = (name) => (runDir ? fs.readFile(path.join(base, name), 'utf8').catch(() => null) : null)
  if (test !== '(command)') {
    // Read directly: readReport gives nothing for a report command that did not pass.
    const stdout = await read(`${command}.stdout`)
    const parsed = stdout === null ? null : selftestReport(stdout)
    const entry = parsed?.report ? reportEntry(parsed.report, test) : null
    if (entry) {
      const stack = entry.stack ? asText(entry.stack).split('\n').slice(0, STACK_LINES).join('\n') : null
      return clip([entry.error ? asText(entry.error) : null, stack].filter(Boolean).join('\n'), 'selftest report')
    }
    const lines = (await read(`${command}.log`))?.split('\n') ?? []
    const at = lines.findIndex((l) => l.includes(test))
    if (at >= 0) return clip(lines.slice(Math.max(0, at - 5), at + 6).join('\n'), 'log')
  }
  const stderr = commands.find((c) => c.id === command)?.stderr
  if (stderr) return clip(stderr, 'stderr tail')
  const log = test === '(command)' ? await read(`${command}.log`) : null
  if (log) return clip(log.split('\n').slice(-20).join('\n'), 'log tail')
  return { source: null, text: null }
}

/** A Markdown fence longer than any backtick run in the text. */
function fenced (text) {
  const fence = '`'.repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1)
  return `${fence}text\n${text}\n${fence}`
}

const failureBlock = (f) => [`### \`${f.command}: ${f.test}\` (${f.basis})`, '', ...(f.from ? [`From the instance entry of \`${f.from.project}\`${f.from.driveId ? ` (drive \`${f.from.driveId}\`)` : f.from.runId ? ` (run \`${f.from.runId}\`)` : ''}.`, ''] : []), ...(f.message ? [f.message, ''] : []),
  ...(f.context ? [`The command against the previous green drive: ${f.context}.`, ''] : []),
  f.excerpt?.text ? `${fenced(f.excerpt.text)}\n_From the ${f.excerpt.source}._` : 'No excerpt found: neither the selftest report, the log nor the stderr tail names it.', ''].join('\n')

const plural = (n, one, many) => (n === 1 ? one : many)

/** The flaky tests of an entry, apart from its failing ones: failed in the whole suite, passed when rerun alone. */
const flakySection = (flaky) => ['## Flaky: failed in the whole suite, passed alone on the same instance', '',
  'These do not make the stage red; each is recorded in the project\'s selftest history as a failure and a pass on one tree.', '',
  ...flaky.map((f) => `- \`${f.command}: ${f.test}\` (rerun in \`${f.dir ?? 'unknown'}\`)`), ''].join('\n')

/** Why an entry's failed tests were or were not rerun, in a line. */
const rerunLine = (rerun) => !rerun ? null
  : rerun.state === 'ran' ? `- Rerun of failed tests alone: ${rerun.tests.length} rerun, ${rerun.tests.filter((t) => t.rerun === 'passed').length} passed alone (flaky), ${rerun.tests.filter((t) => t.rerun !== 'passed').length} failed again or not observed`
    : rerun.state === 'skipped' ? `- Rerun of failed tests alone: not done, ${rerun.reason}: ${rerun.message}`
      : `- Rerun of failed tests alone: ${rerun.state}${rerun.error ? ` (${rerun.error})` : ''}`

/** Every failing test with its excerpt, in parts of at most `maxBytes`, split only between tests. */
export function failureAttachments ({ name, failures, unread = [], flaky = [], maxBytes }) {
  const head = (i, n) => `# Failing tests: ${name}${n > 1 ? ` (part ${i} of ${n})` : ''}\n\nAll ${failures.length} failing ${plural(failures.length, 'test', 'tests')} with ${plural(failures.length, 'its excerpt', 'their excerpts')}.\n\n`
  const blocks = failures.map(failureBlock)
  if (flaky.length) blocks.push(flakySection(flaky))
  if (unread.length) blocks.push(['## Reports that could not be read', '', ...unread.map((u) => `- \`${u.command}\`: ${u.reason}`), ''].join('\n'))
  const headroom = Buffer.byteLength(head(9999, 9999))
  const parts = []
  let current = []
  let bytes = headroom
  for (const block of blocks) {
    const size = Buffer.byteLength(block) + 1
    if (current.length && bytes + size > maxBytes) { parts.push(current); current = []; bytes = headroom }
    current.push(block)
    bytes += size
  }
  if (current.length) parts.push(current)
  return parts.map((blocksOf, i) => ({ name: parts.length === 1 ? 'failing-tests.md' : `failing-tests-${i + 1}.md`, text: head(i + 1, parts.length) + blocksOf.join('\n') }))
}

// ------------------------------------------------- what changed since the last verification

const boundedPaths = (paths, max = CHANGE_PATHS) => ({ paths: paths.slice(0, max), total: paths.length })
const realOf = (p) => fs.realpath(p).catch(() => p)
const inLink = (rel, at) => rel === at || rel.startsWith(`${at}/`)

/**
 * What changed since the last verification in every checkout a cycle snapshotted (`record.changes`; information only):
 * - the range: from the same checkout's `to` in the newest earlier record that has one (a record from before this, its
 *   entry's snapshot.base.headCommit), else every commit since COVERAGE_BASELINE; to the HEAD the snapshot was cut from
 *   (`snapshot-base`), or for a checkout an entry read through a link, its HEAD read right after (`read-after-snapshot`);
 * - each commit with its author and subject, attributed to a cycle checkpoint (an earlier record's chain step), else to
 *   the delivered runs it carries (staging-coverage.mjs commitDeliveries, by content), else by hand; `handPaths` are its
 *   paths no carried delivery explains;
 * - the deliveries since the last verification that it did not cover, and the paths git status listed after the snapshot.
 * `records` are the earlier cycle records, newest first. A checkout that cannot be read is `{checkout, error}`.
 */
export async function cycleChanges ({ record, records, projectPathOf, listIssues, listHomes = null, git = readGit, clock = systemClock }) {
  const ownMemo = new Map()
  const ownCheckout = (project) => {
    if (!ownMemo.has(project)) ownMemo.set(project, Promise.resolve().then(() => projectPathOf(project)).then((dir) => (dir ? realOf(dir) : null), () => null))
    return ownMemo.get(project)
  }
  const repos = new Map()
  const repoOf = (checkout) => {
    if (!repos.has(checkout)) repos.set(checkout, { checkout, project: null, readBy: new Set(), to: null, uncommitted: null, error: null, links: [] })
    return repos.get(checkout)
  }
  for (const entry of record.projects ?? []) {
    const at = entry.atSnapshot
    if (!at?.checkouts) continue
    const own = await ownCheckout(entry.project)
    for (const c of at.checkouts) {
      const repo = repoOf(await realOf(c.checkout))
      repo.readBy.add(entry.project)
      if (c.error) repo.error ??= c.error
      else repo.uncommitted ??= c.uncommitted ?? null
      if (repo.checkout === own) {
        repo.project = entry.project
        const head = entry.snapshot?.base?.headCommit ?? null
        repo.to = head ? { commit: head, at: entry.snapshotAt ?? at.readAt ?? null, basis: 'snapshot-base' } : c.head ? { commit: c.head, at: at.readAt ?? entry.snapshotAt ?? null, basis: 'read-after-snapshot' } : repo.to
      } else if (!repo.to && c.head) repo.to = { commit: c.head, at: at.readAt ?? entry.snapshotAt ?? null, basis: 'read-after-snapshot' }
    }
    for (const l of entry.snapshot?.links ?? []) {
      if (l.owner) repoOf(await realOf(l.owner)).links.push({ project: entry.project, path: l.path, prefix: l.prefix ?? '' })
    }
  }
  // A checkout no entry owns may still be a project's (a framework read only through its instances' links).
  for (const repo of repos.values()) {
    if (repo.project) continue
    for (const e of record.projects ?? []) if (await ownCheckout(e.project) === repo.checkout) { repo.project = e.project; break }
  }

  const fromOf = async (checkout) => {
    for (const r of records) {
      const covered = new Map((r.projects ?? []).flatMap((e) => (e.coverage?.covered ?? []).map((c) => [c.runId, r.id])))
      const prior = (r.changes?.repositories ?? []).find((x) => x.checkout === checkout && x.range?.to?.commit)
      if (prior) return { commit: prior.range.to.commit, at: prior.range.to.at ?? null, cycleId: r.id, basis: 'previous-cycle', covered }
      for (const e of r.projects ?? []) {
        if (e.snapshot?.base?.headCommit && await ownCheckout(e.project) === checkout) return { commit: e.snapshot.base.headCommit, at: e.snapshotAt ?? null, cycleId: r.id, basis: 'previous-cycle-snapshot', covered }
      }
    }
    return null
  }
  const checkpointsOf = async (checkout) => {
    const out = new Map()
    for (const r of records) {
      for (const step of r.outcome?.bump?.chain ?? []) {
        if (!step.afterCommit?.commit || await ownCheckout(step.project) !== checkout) continue
        for (const sha of await stepCommits({ checkout, headBefore: step.headBefore ?? null, commit: step.afterCommit.commit, git })) if (!out.has(sha)) out.set(sha, { cycleId: r.id, project: step.project })
      }
    }
    return out
  }

  const repositories = []
  for (const repo of [...repos.values()].sort((a, b) => (a.checkout < b.checkout ? -1 : a.checkout > b.checkout ? 1 : 0))) {
    const head = { checkout: repo.checkout, project: repo.project, readBy: [...repo.readBy].sort() }
    try {
      if (!repo.to?.commit) throw new Error(repo.error ? `the checkout could not be read after the snapshot: ${repo.error}` : 'no HEAD of this checkout was read at the snapshot')
      const from = await fromOf(repo.checkout)
      const since = from ? from.at : COVERAGE_BASELINE
      const range = await rangeCommits({ checkout: repo.checkout, from: from?.commit ?? null, to: repo.to.commit, since: from ? null : COVERAGE_BASELINE, git })
      const byProject = new Map()
      for (const l of repo.links) byProject.set(l.project, [...(byProject.get(l.project) ?? []), l])
      const sources = [
        ...(repo.project ? [{ project: repo.project, projectPath: repo.checkout, own: true, translate: (rel) => rel }] : []),
        ...[...byProject].filter(([project]) => project !== repo.project).map(([project, links]) => ({
          project, projectPath: null, own: false,
          translate: (rel) => { const l = links.find((x) => inLink(rel, x.path)); return l ? [l.prefix, rel.slice(l.path.length + 1)].filter(Boolean).join('/') : null }
        }))
      ].map((s) => ({ ...s, listIssues, ...(listHomes ? { listHomes } : {}) }))
      const { delivered, perCommit } = await commitDeliveries({ sources, commits: range.commits, readAt: treeReader(repo.checkout, { git }), since, snapshotAt: repo.to.at, verified: from?.covered ?? new Map() })
      const checkpoints = await checkpointsOf(repo.checkout)
      const list = range.commits.map((c) => {
        const carried = perCommit[c.sha] ?? { runs: [], explained: [] }
        const checkpoint = checkpoints.get(c.sha) ?? null
        return {
          sha: c.sha, parent: c.parent, author: c.author, authoredAt: c.authoredAt, subject: c.subject,
          attribution: checkpoint ? 'cycle-checkpoint' : carried.runs.length ? 'delivered' : 'by-hand',
          ...(checkpoint ? { checkpoint } : {}),
          runs: carried.runs,
          handPaths: boundedPaths(c.paths.filter((p) => !carried.explained.includes(p)))
        }
      })
      repositories.push({
        ...head,
        range: { from: from ? { commit: from.commit, at: from.at, cycleId: from.cycleId } : null, to: repo.to, basis: from ? from.basis : 'since-coverage-baseline', since, fromIsAncestor: range.fromIsAncestor },
        commits: { list, total: range.total },
        deliveries: delivered,
        uncommitted: repo.uncommitted ?? { paths: [], total: 0 }
      })
    } catch (error) {
      repositories.push({ ...head, error: error.message })
    }
  }
  return { computedAt: clock.iso(), limits: CHANGE_LIMITS, repositories }
}

/**
 * The change list as the API, the page and a red issue show it: `not-computed` (a cycle still running, or a record from
 * before change lists), `failed` with its error, or per repository its sections in this order: the issues delivered, the
 * commits by hand (a delivered commit that also changed paths no delivery explains is one too, `mixed`), the uncommitted
 * paths. A cycle checkpoint is never a commit by hand.
 */
export function changeList (record) {
  const changes = record?.changes
  if (!changes) return { state: 'not-computed' }
  if (changes.error) return { state: 'failed', error: changes.error }
  return {
    state: 'computed', computedAt: changes.computedAt ?? null, limits: changes.limits ?? [],
    repositories: (changes.repositories ?? []).map((r) => {
      const head = { checkout: r.checkout, project: r.project ?? null, readBy: r.readBy ?? [] }
      if (r.error) return { ...head, error: r.error }
      const byHand = (r.commits?.list ?? []).filter((c) => c.attribution === 'by-hand' || (c.attribution === 'delivered' && c.handPaths?.total > 0))
      return {
        ...head, range: r.range, commits: { shown: r.commits?.list?.length ?? 0, total: r.commits?.total ?? 0 },
        sections: [
          { kind: 'delivered', items: r.deliveries ?? [] },
          { kind: 'by-hand', items: byHand.map((c) => ({ sha: c.sha, author: c.author, authoredAt: c.authoredAt, subject: c.subject, handPaths: c.handPaths, ...(c.attribution === 'delivered' ? { mixed: true, runs: c.runs } : {}) })) },
          { kind: 'uncommitted', paths: r.uncommitted?.paths ?? [], total: r.uncommitted?.total ?? 0 }
        ]
      }
    })
  }
}

const short = (sha) => String(sha ?? '').slice(0, 10)

/**
 * The change list of the repositories a red project's snapshot read (`projects`: the entry's, a derived entry's sources
 * too), as its issue quotes it after the failing tests: at most SHOWN_FAILURES issues delivered and commits by hand and
 * SHOWN_PATHS uncommitted paths per repository, the rest named in the record.
 */
export function changesSection (list, { record, projects }) {
  const where = `\`issues/.verification/${record.date}/cycle.json\` (\`changes\`)`
  const lines = ['## Changes since the last verification', '']
  if (list.state === 'not-computed') return [...lines, 'The cycle recorded no change list.', ''].join('\n')
  if (list.state === 'failed') return [...lines, `The change list could not be computed: ${list.error}`, ''].join('\n')
  const repos = list.repositories.filter((r) => projects.includes(r.project) || (r.readBy ?? []).some((p) => projects.includes(p)))
  if (!repos.length) return [...lines, 'No checkout this project\'s snapshot read is in the change list.', ''].join('\n')
  const more = (shown, total) => (total > shown ? [`- … ${total - shown} more in ${where}`] : [])
  for (const r of repos) {
    lines.push(`### \`${r.checkout}\`${r.project ? ` (${r.project})` : ''}`, '')
    if (r.error) { lines.push(`Not read: ${r.error}`, ''); continue }
    const range = r.range ?? {}
    lines.push(range.from ? `Commits \`${short(range.from.commit)}..${short(range.to?.commit)}\`, since cycle ${range.from.cycleId} (${r.commits.total} ${plural(r.commits.total, 'commit', 'commits')}).` : `Commits of \`${short(range.to?.commit)}\` since ${range.since} (no earlier verification of this checkout; ${r.commits.total} ${plural(r.commits.total, 'commit', 'commits')}).`, '')
    const [delivered, byHand, uncommitted] = r.sections
    lines.push(`#### Issues delivered (${delivered.items.length})`, '')
    for (const d of delivered.items.slice(0, SHOWN_FAILURES)) lines.push(`- \`${d.project}/${d.issueId}\`${d.issueName ? ` ${d.issueName}` : ''}: run \`${d.runId}\`, delivered ${d.at ?? 'at an unknown time'}, ${d.commits.length ? `committed in ${d.commits.map((s) => `\`${short(s)}\``).join(', ')}` : 'uncommitted'}`)
    lines.push(...more(Math.min(SHOWN_FAILURES, delivered.items.length), delivered.items.length), ...(delivered.items.length ? [] : ['None.']), '')
    lines.push(`#### Commits by hand (${byHand.items.length})`, '')
    for (const c of byHand.items.slice(0, SHOWN_FAILURES)) lines.push(`- \`${short(c.sha)}\` ${c.author}: ${c.subject}${c.mixed ? ` (also carries ${c.runs.length} delivered ${plural(c.runs.length, 'run', 'runs')}; ${c.handPaths.total} ${plural(c.handPaths.total, 'path', 'paths')} no delivery explains)` : ''}`)
    lines.push(...more(Math.min(SHOWN_FAILURES, byHand.items.length), byHand.items.length), ...(byHand.items.length ? [] : ['None.']), '')
    lines.push(`#### Uncommitted changes (${uncommitted.total})`, '')
    for (const p of uncommitted.paths.slice(0, SHOWN_PATHS)) lines.push(`- \`${p}\``)
    lines.push(...more(Math.min(SHOWN_PATHS, uncommitted.paths.length), uncommitted.total), ...(uncommitted.total ? [] : ['None.']), '')
  }
  return lines.join('\n')
}

/** The report of a red project's issue: the cycle, the run, why it is red, the first failing tests, then what changed. */
export function redIssueReport ({ record, entry, name, stage, failures, unread = [], flaky = [], parts = [], changes = null }) {
  const lines = [`# ${name}`, '',
    `The full verification ${record.id} found ${entry.project} red on ${stage}. The cycle opened this issue with that cycle's evidence; no version was bumped.`, '',
    `- Cycle: \`${record.id}\` (record \`issues/.verification/${record.date}/cycle.json\`)`,
    entry.mode === 'derived' ? `- No drive of its own: the entry is derived from the instance entries of this cycle whose snapshots materialized ${entry.project}'s checkout (${entry.derived?.rule ?? 'every one green'}).`
      : entry.mode === 'instance' ? `- Drive: \`${entry.driveId}\` on stage instance \`${entry.instance?.name ?? 'none created'}\`${entry.instance?.destroyed ? (entry.instance.destroyed.passed ? ' (destroyed)' : ` (its destroy failed: ${entry.instance.destroyed.error})`) : ''}; evidence \`${entry.evidence?.dir ?? entry.runDir ?? 'none'}\`` : entry.runId ? `- Run: \`${entry.runId}\` in \`${entry.runHome}\`` : '- Run: none started']
  if (entry.derived) {
    lines.push('- Derived from:')
    for (const f of entry.derived.from) {
      const bad = entry.derived.red.find((r) => r.project === f.project)
      lines.push(`  - \`${f.project}\` on ${f.stage ?? 'its stage'}: ${bad ? bad.reason : 'green'}${f.driveId ? `, drive \`${f.driveId}\`` : f.runId ? `, run \`${f.runId}\`` : ''}; evidence \`${f.evidence ?? 'none'}\``)
    }
    if (entry.derived.unmaterialized?.total) lines.push(`- Framework paths no instance's snapshot held (untested): ${entry.derived.unmaterialized.total}, first ${entry.derived.unmaterialized.paths.map((p) => `\`${p}\``).join(', ')}`)
  }
  if (entry.incomplete) lines.push(`- Incomplete: ${entry.incomplete.reason}: ${entry.incomplete.message}`)
  if (entry.status) lines.push(`- Run status: ${entry.status}${entry.blockedReason ? ` (${entry.blockedReason})` : ''}${entry.release ? `; release ${entry.release.status}` : ''}`)
  if (entry.refusal) lines.push(`- Not started: ${entry.refusal.code ? `${entry.refusal.code}: ` : ''}${entry.refusal.message}`)
  if (entry.check) {
    lines.push(`- Full check: ${entry.check.result ?? 'no result'}, gate ${entry.check.gating}${entry.check.baseline?.cycleId ? `, compared with cycle ${entry.check.baseline.cycleId}` : ', no previous green cycle to compare with'}`)
    if (entry.check.selftestVerdict) lines.push(`- Selftest comparison: ${entry.check.selftestVerdict}${entry.check.selftestReason ? ` (${entry.check.selftestReason})` : ''}`)
  }
  if (rerunLine(entry.rerun)) lines.push(rerunLine(entry.rerun))
  const moving = entry.snapshotDuringEdits ? movingPaths(entry.snapshotMotion) : []
  if (entry.snapshotDuringEdits) {
    const m = entry.snapshotMotion
    lines.push(`- Snapshot taken during edits: ${m.during?.total ?? 0} ${plural(m.during?.total ?? 0, 'path', 'paths')} changed while it was read, ${m.recent?.total ?? 0} within ${Math.round((m.windowMs ?? 0) / 60000)} minutes before it (newest change ${m.newest?.at ?? 'unknown'}${m.newest ? ` in \`${m.newest.path}\`` : ''}). The failures may come from a half-done change; the verdict was not changed.`)
  }
  lines.push('')
  if (moving.length) lines.push('## Moving paths at snapshot time', '', ...moving.map((p) => `- \`${p.checkout}\`: \`${p.path}\``), ...(moving.length >= SHOWN_PATHS ? ['', `The first ${moving.length} are shown; the cycle record's \`snapshotMotion\` has the totals.`] : []), '')
  if (failures.length) {
    lines.push(entry.derived ? `## Failing tests of the instance entries it is derived from (${failures.length})` : `## Failing tests (${failures.length})`, '')
    if (failures.length > SHOWN_FAILURES) lines.push(`The first ${SHOWN_FAILURES} are shown here; every one is in the attachment named below.`, '')
    for (const f of failures.slice(0, SHOWN_FAILURES)) lines.push(failureBlock(f))
  } else lines.push('## Failing tests', '', entry.derived ? 'The instance entries it is derived from name no failing test; the lines above say why each is not green.' : 'The check names no failing test; the run status above says why the stage is red.', '')
  // What changed since the last verification, right after the failing tests (changesSection).
  if (changes) lines.push(changes)
  if (unread.length) lines.push('## Reports that could not be read', '', ...unread.map((u) => `- \`${u.command}\`: ${u.reason}`), '')
  if (flaky.length) lines.push(flakySection(flaky))
  if (parts.length) lines.push(`All ${failures.length} failing ${plural(failures.length, 'test', 'tests')} with ${plural(failures.length, 'its excerpt', 'their excerpts')}: ${parts.map((p) => `\`${p.name}\``).join(', ')} on the report step (000).`, '')
  return lines.join('\n')
}

const report = ({ project, stage }) => `# Full verification of ${project} on ${stage}

This is the panel's full verification (a cycle after a number of deliveries, on request, or at a
configured time), not a reported problem. Release the project's development
checkout as it stands to the staging environment \`${stage}\` and assess that release as for any staging
release. After the release, the engine drives the project's full check tier on the same snapshot and
compares it with the previous green cycle; a new failure stops the run on its own.

Nothing is to be changed, delivered or opened: no source edit, no version bump, no issue. Accept the
release when the release evidence shows it healthy; reject it, with the evidence, when it does not.
`

/**
 * The scheduler and the cycle. `supervisor` is the run supervisor (freeze, thaw,
 * busy, start, resume, isActive); `issues` the issue store (listProjects,
 * listIssues, ensureRunHome); everything time-based runs on `clock`.
 */
export function createFullVerification ({
  supervisor,
  issues,
  clock = systemClock,
  settings = () => hostSettings().fullVerification,
  configRoot = process.env.DEVPANEL_CONFIG_ROOT,
  verificationDir = path.join(issues.ISSUES_DIR, '.verification'),
  resolve = (playbookId, options) => resolvePlaybook(playbookId, options),
  infrastructureOf: injectedInfrastructureOf = null,
  readRun = (issuePath, runId) => fs.readFile(path.join(issuePath, 'runs', runId, 'run.json'), 'utf8').then(JSON.parse),
  emit = null,
  /** The projects' configuration (`framework:` declarations). */
  projectsConfig: injectedProjectsConfig = null,
  /*
   * What a cycle decides from, read once (readCycleConfig): the project list, each project's infrastructure and
   * the projects' configuration from one load, and what could not be read. A caller that injects
   * infrastructureOf/projectsConfig (the tests' fakes) gets inputs built from those, with nothing unreadable.
   */
  cycleInputs: injectedCycleInputs = null,
  // The projects root the issue store and supervisor read (issues.js PROJECTS_DIR, fixed at load), never a later reading.
  projectsDir = issues.PROJECTS_DIR,
  discovery = undefined,
  env = process.env,
  /** Run a project action to its end; resolves with its operation record (project-actions.mjs). */
  runAction = async ({ project, actionId, args, signal = null }) => (await startProjectAction({ project, actionId, args, root: configRoot, actor: 'full-verification', emit: emitAction ?? (() => {}), signal })).done,
  emitAction = null,
  /** A project's version: its root `version` file's first line, else package.json's version, else null. */
  versionOf = async (project) => {
    const dir = projectPath(project, projectsRoot())
    const file = await fs.readFile(path.join(dir, 'version'), 'utf8').catch(() => null)
    if (file?.trim()) return file.trim().split('\n')[0].trim()
    return fs.readFile(path.join(dir, 'package.json'), 'utf8').then((t) => JSON.parse(t).version ?? null, () => null)
  },
  maxAttachmentBytes = issues.MAX_FILE_BYTES ?? 25 * 1024 * 1024,
  pollMs = 5000,
  log = console,
  // A cycle on a stage instance (runInstanceStage): the snapshot of a project's checkout and its release,
  // the drive (runtime/checks.mjs runChecks underneath), the destroy of the drive's instances, the coverage
  // of its snapshot, and the project's checkout.
  provision = (args) => gitWorktreeProvider.create(args),
  releaseWorkspace = (workspace) => gitWorktreeProvider.release(workspace),
  drive = undefined,
  destroyInstances = (driveId, options) => destroyRunInstances(driveId, options),
  coverageOf = ({ views, ...args }) => cycleSnapshotCoverage({ ...args, ...(views ? viewReader(views) : {}), listIssues: (p, o) => issues.listIssues(p, o), listHomes: (p) => issues.listRunHomes?.(p) ?? [] }),
  projectPathOf = (project) => resolveProjectPath(project),
  // The delivery trigger (verification-trigger.mjs): how many deliveries a stage takes, and a project's deliveries.
  afterDeliveries = () => hostSettings().verificationTrigger.afterDeliveries,
  deliveriesOf = async (project) => projectDeliveries({ project, projectPath: await projectPathOf(project).catch(() => null), listIssues: (p, o) => issues.listIssues(p, o), listHomes: (p) => issues.listRunHomes?.(p) ?? [] }),
  deliveryPollMs = 15 * 60 * 1000,
  /** Told when a cycle ended (the top-level supervisor's verification-ended event); never throws into the cycle. */
  onEnded = null,
  // What the cycle knows of the bytes it tested (runtime/full-verification-snapshot.mjs): a reading of the checkouts a
  // snapshot of `projectDir` reads (plus `extra`), the window before a snapshot in which a change means it was moving,
  // where a snapshot lives, a checkout's HEAD, and a commit compared with the tested views of its checkout.
  readMotion = async ({ projectDir, policy = {}, extra = [] }) => readCheckouts([projectDir, ...await snapshotCheckouts(projectDir, policy), ...extra]),
  motionWindowMs = MOTION_WINDOW_MS,
  recordSnapshot = (args) => snapshotRecord(args),
  compareSnapshots = (args) => snapshotDiff(args),
  headOf = async (checkout) => (await readGit(['-C', checkout, 'rev-parse', 'HEAD'])).trim(),
  compareCommit = (args) => committedBeyond(args),
  // The gates (cycle-gates.mjs): each stage's HostName, resolved once at the freeze and pinned for the gate and for every
  // drive of the cycle; what the cycle snapshots (S), compared with a writer's repositories.
  resolveHost = (ssh) => resolveDriveHost(ssh, { windowMs: 0, retryMs: 0 }),
  snapshottedOf = async (projects) => {
    const repositories = new Set(), worktrees = new Set()
    for (const project of projects) {
      const dir = await projectPathOf(project)
      worktrees.add(await fs.realpath(dir))
      // Each project's own snapshot policy (its resolved workspace and fence, as its stage snapshots it); one that does not
      // resolve is read with the strictest reading, materialized links and owner selection.
      const resolution = await Promise.resolve().then(() => resolve('deployment', { root: configRoot, runOptions: { environment: 'staging' }, projectId: project })).catch(() => null)
      const resolved = resolution?.ok ? resolution.resolved : null
      const policy = resolved
        ? { ...(resolved.workspace ?? {}), base: 'working-tree', requireCleanBase: false, selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, nested: hostSettings().nestedRepositories }
        : { base: 'working-tree', symlinks: 'materialize', selection: 1, nested: hostSettings().nestedRepositories }
      const found = await snapshotRepositories(dir, policy)
      for (const r of found.repositories) repositories.add(r)
      // The checkouts the snapshot reads, not dirname(common dir): a linked worktree is not its main checkout.
      for (const w of found.worktrees ?? []) worktrees.add(w)
      const store = gitStoreDir(project)
      if (store) repositories.add(store)
    }
    return { repositories: [...repositories].sort(), worktrees: [...worktrees].sort(), unknown: false }
  },
  // Note 001: whatever the frozen cycle waits for is bounded (fullVerification.maxWaitMinutes, default 240); at the bound
  // the cycle ends interrupted, not run, and admission opens. `graceMs`: how long the stops it asks for are waited for.
  maxWaitMs = null,
  graceMs = 60_000,
  // How long the resumes after the thaw may take before the cycle records its end anyway (a resume that stalls never holds it).
  resumeMs = 60_000,
  // The change list (cycleChanges): what a cycle records of what changed since the last verification, and how long it may take.
  changesOf = null,
  changesMs = CHANGES_MS
} = {}) {
  const infrastructureOf = injectedInfrastructureOf ?? ((project) => projectInfrastructure(project, { root: configRoot }))
  const projectsConfig = injectedProjectsConfig ?? (async () => (await loadConfig({ root: configRoot })).projects)
  const cycleInputs = injectedCycleInputs ?? (injectedInfrastructureOf || injectedProjectsConfig
    ? async () => {
      const projects = (await issues.listProjects()).map((p) => p.id ?? p)
      const infras = new Map()
      for (const id of projects) infras.set(id, await Promise.resolve().then(() => infrastructureOf(id)).catch((error) => ({ error: error.message })))
      return { projects, infras, config: await Promise.resolve().then(() => projectsConfig()).catch(() => null), unreadable: [] }
    }
    : () => readCycleConfig({ root: configRoot, projectsDir: projectsDir ?? projectsRoot(), discovery: discovery === undefined ? projectDiscovery() : discovery, env }))
  // The inputs of the cycle running now (one at a time): its stages and its checkpoint chain read them, never a later reading.
  let activeInputs = null
  let cancelDeliveries = null
  // The entrance that starts the Full verification run (setEntrance), the delivery check's refused hosts
  // ({host -> count}) and the runs it started ({runId -> {host, count}}).
  let entrance = null
  const refusedAt = new Map()
  const entranceRuns = new Map()
  let deliveryCheckRunning = null
  let lastDeliveryCheck = null
  let current = null
  let running = null
  let stopped = false
  // The cycle running now: each stage host's pinned connection (by hostRef), and its interruption.
  let pinnedHosts = new Map()
  // Each cycle's own cancellation, interruption and pinned hosts (controlOf), bound to its record: a task of an earlier
  // cycle still settling never reads a later cycle's signal or pins (late-cycle-work). `tasks`: what its bounded awaits
  // still run, followed through the interruption's grace and named when admission opens.
  const controls = new WeakMap()
  const NEVER = new Promise(() => {})
  const controlOf = (record) => controls.get(record) ?? { abort: null, interrupted: NEVER, notify: null, tasks: new Map(), pinned: new Map() }
  const signalOf = (record) => controlOf(record).abort?.signal ?? null
  const pinOf = (record, hostRef) => controlOf(record).pinned.get(hostRef) ?? null
  // Per project, how this cycle's entry snapshot was taken (checkout, policy, where): the recheck before the chain takes it
  // again. The cycle's own (cross-cycle-checkpoint-input): a stage of an earlier cycle that sets its input after the bound
  // writes into its own cycle's map, never into the one a later cycle's recheck reads.
  const snapshotInputsOf = (record) => controls.get(record)?.snapshotInputs ?? null
  /** An await the frozen cycle races against its interruption only (no bound of its own: what it waits for is bounded elsewhere). */
  const orInterrupted = (record, promise) => Promise.race([promise, controlOf(record).interrupted])
  const maxWait = () => maxWaitMs ?? (hostSettings().verificationTrigger?.maxWaitMinutes ?? 240) * 60_000
  class CycleInterrupted extends Error {}
  /** An error that is the cycle's own interruption (its bound, or a start the supervisor refused for it): the stage reads interrupted. */
  const cutByInterruption = (error) => error instanceof CycleInterrupted || error?.code === 'CYCLE_INTERRUPTED'
  const RERUN_INTERRUPTED = 'the cycle was interrupted; no further rerun drive was started'
  /**
   * A bound reached (note 001), or a Stop of the run that wraps the cycle (full-verification-run.mjs, reason `stopped`):
   * the whole cycle is interrupted; its stage runs are asked to stop and nothing starts after.
   */
  function interrupt (record, label, { reason = 'wait-bound', by = null } = {}) {
    if (record.interruption) return
    record.interruption = reason === 'wait-bound'
      ? { reason: 'wait-bound', label, at: clock.iso(), boundMinutes: Math.round(maxWait() / 60_000) }
      : { reason, label, at: clock.iso(), by }
    controlOf(record).abort?.abort()
    for (const e of record.projects ?? []) {
      if (e.runId && ['running', 'starting'].includes(e.state)) Promise.resolve(supervisor.stop?.({ project: e.project, issueId: e.issueId, runId: e.runId })).catch(() => {})
    }
    controlOf(record).notify?.()
  }
  /** An await of the frozen cycle, bounded from its start: at the bound the cycle is interrupted and this await abandoned. */
  async function bounded (record, label, promise) {
    const c = controlOf(record)
    const task = Promise.resolve(promise)
    const id = Symbol(label)
    c.tasks.set(id, { label, since: clock.iso() })
    const done = () => { c.tasks.delete(id) }
    task.then(done, done)
    const disarm = clock.after(maxWait(), () => interrupt(record, label))
    try {
      return await Promise.race([task, c.interrupted])
    } finally {
      disarm?.()
    }
  }

  const wait = (ms) => new Promise((resolve) => clock.after(ms, resolve))
  const changed = (record) => emit?.({ type: 'verification:changed', id: record.id, state: record.state })

  /*
   * A cycle's record writes do not wait for one another (late-cycle-record-write): each serializes the record as it is
   * when called, under a sequence number per cycle, into a temporary file of its own, and publishes it only if no later
   * write of that cycle has landed. The checks and the rename happen in one synchronous block, so a write that stalled
   * (before the bound, say) can neither hold back the interrupted result or the announcement nor land after them, and it
   * goes only to the file that holds its cycle at that moment: cycle.json while that cycle is the latest, else the
   * cycle.<n>.json a later cycle of its date rotated it to, never over another cycle's record. A rotation in progress
   * is waited for and the destination read again.
   */
  const writeSeq = new Map() // cycle id -> { issued, landed }
  const issuedIds = new Set()
  // A cycle's entries as they stood when it settled (its outcome handled, or its interruption recorded): every later
  // write puts them back, in memory and on disk, so a stage that returns after the bound changes nothing of them.
  const sealedEntries = new Map() // cycle id -> projects
  const seal = (record) => { sealedEntries.set(record.id, JSON.stringify(record.projects ?? [])) }
  /** How long the end's announcement may take, the listener and its record write each (a stall cannot leave the cycle running). */
  const ANNOUNCE_MS = 30_000
  const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(TIMED_OUT), ms).unref?.())])
  let rotations = 0
  let rotating = null
  /** A record write after the thaw: awaited a few seconds at most (a write that stalls cannot hold the cycle's end). */
  const settleWrite = (record) => Promise.race([
    write(record).catch((error) => log.warn?.(`[devpanel] the full verification record ${record.id} could not be written: ${error.message}`)),
    new Promise((resolve) => setTimeout(resolve, 5000).unref?.())
  ])
  async function write (record) {
    if (sealedEntries.has(record.id)) record.projects = JSON.parse(sealedEntries.get(record.id))
    const seqs = writeSeq.get(record.id) ?? { issued: 0, landed: 0 }
    writeSeq.set(record.id, seqs)
    const seq = ++seqs.issued
    const data = JSON.stringify(record, null, 2) + '\n'
    const dir = path.join(verificationDir, record.date)
    await fs.mkdir(dir, { recursive: true })
    const tmp = path.join(dir, `.cycle-${crypto.randomUUID()}.tmp`)
    let published = false
    try {
      const handle = await fs.open(tmp, 'wx', 0o600)
      try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
      for (;;) {
        if (seq <= seqs.landed) return false
        while (rotating) await rotating
        const generation = rotations
        const file = current === record ? path.join(dir, 'cycle.json') : await recordFileOf(record)
        // From here to the rename nothing is awaited: no later write of this cycle and no rotation can come between.
        if (rotating || generation !== rotations) continue
        if (seq <= seqs.landed) return false
        if (!file) return false
        renameSync(tmp, file)
        published = true
        seqs.landed = seq
        break
      }
    } finally {
      if (!published) { try { rmSync(tmp, { force: true }) } catch {} }
    }
    changed(record)
    return true
  }

  /** Keep an earlier cycle of the same date as cycle.<n>.json; cycle.json is always the latest. */
  function rotate (date) {
    const run = (async () => {
      const dir = path.join(verificationDir, date)
      await fs.mkdir(dir, { recursive: true })
      const names = await fs.readdir(dir)
      const kept = names.filter((n) => /^cycle\.\d+\.json$/.test(n)).length
      if (names.includes('cycle.json')) {
        await fs.rename(path.join(dir, 'cycle.json'), path.join(dir, `cycle.${kept + 1}.json`))
        return kept + 2
      }
      return kept + 1
    })()
    // A write resolving its destination meanwhile waits for the rotation and reads it again.
    let settled
    const token = new Promise((resolve) => { settled = resolve })
    rotating = token
    rotations++
    return run.finally(() => { rotations++; if (rotating === token) rotating = null; settled() })
  }

  /**
   * The newest cycle record. With `strict` (latest(), what the pages show) a listing or a newest record that exists
   * but cannot be read throws (503) instead of falling back to an older cycle; only a missing one is passed over.
   */
  async function latestRecord ({ strict = false } = {}) {
    const unreadable = (what, error) => Object.assign(new Error(`${what} cannot be read: ${error.message}`), { status: 503 })
    const listed = await fs.readdir(verificationDir).catch((error) => {
      if (strict && error.code !== 'ENOENT') throw unreadable('the verification directory', error)
      return []
    })
    const dates = listed.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse()
    for (const date of dates) {
      const record = await fs.readFile(path.join(verificationDir, date, 'cycle.json'), 'utf8').then(JSON.parse, (error) => {
        if (strict && error.code !== 'ENOENT') throw unreadable(`the cycle record of ${date}`, error)
        return null
      })
      if (record) return record
    }
    return null
  }

  // ------------------------------------------------------------ the settings

  function readSettings () {
    try { return settings() } catch (error) { log.warn?.(`[devpanel] full verification: the host settings could not be read: ${error.message}`); return null }
  }

  // ----------------------------------------------------- the delivery trigger

  /** Each project's infrastructure, as the cycle reads it; a project whose configuration cannot be read is left out here. */
  async function readStages () {
    const entries = []
    const infras = new Map()
    for (const p of await issues.listProjects()) {
      const id = p.id ?? p
      const infra = await infrastructureOf(id).catch(() => undefined)
      if (infra === undefined) continue
      infras.set(id, infra)
      entries.push(stageOf(id, infra))
    }
    return { entries, infras }
  }

  /** The stages a cycle can verify, with their projects: what the delivery trigger counts, per stage host. */
  async function countableStages () {
    const { entries, infras } = await readStages()
    const hosts = protectedHosts(infras)
    const stages = new Map()
    for (const e of entries.filter((x) => verifiable(x, infras.get(x.project), hosts))) {
      const s = stages.get(e.host) ?? { host: e.host, stage: e.stage, projects: [] }
      s.projects.push(e.project)
      stages.set(e.host, s)
    }
    return [...stages.values()]
  }

  /**
   * Count each stage's deliveries (verification-trigger.mjs) and start a cycle when one is due.
   * Coalesced: a check asked for while one runs gets that one. Never throws.
   */
  function deliveryCheck () {
    if (deliveryCheckRunning) return deliveryCheckRunning
    deliveryCheckRunning = (async () => {
      const threshold = afterDeliveries()
      // 0: the engine never starts a cycle on its own; the timing is people's and the top-level supervisor's.
      // A Full verification run being started or driven (still previewing, before its cycle runs) is waited for.
      if (!threshold || running || supervisor.frozen?.() || entrance?.busy?.()) return lastDeliveryCheck
      const counts = await deliveryCounts({ stages: await countableStages(), deliveriesOf, records: await cycleRecords(verificationDir), threshold })
      lastDeliveryCheck = { at: clock.iso(), threshold, stages: counts.map(({ runs, ...c }) => ({ ...c, runs: runs.map((r) => ({ project: r.project, issueId: r.issueId, runId: r.runId, at: r.at })) })) }
      // A host whose last start was refused is asked again only once its count grew. Kept in this process only:
      // a restart forgets it and allows one more attempt.
      const due = counts.find((c) => c.due && !(refusedAt.has(c.host) && refusedAt.get(c.host) >= c.count))
      if (!due || running) return lastDeliveryCheck
      // The cycle starts only as a Full verification playbook run (full-verification-run.mjs startEntrance).
      if (!entrance?.start) { log.warn?.('[devpanel] the full verification is due, but no entrance to start its run is set; nothing started'); return lastDeliveryCheck }
      const deliveries = { host: due.host, stage: due.stage, count: due.count, threshold, runs: due.runs.map((r) => ({ project: r.project, issueId: r.issueId, runId: r.runId, at: r.at })) }
      try {
        const started = await entrance.start({ trigger: 'deliveries', by: 'deliveries', deliveries })
        refusedAt.delete(due.host)
        if (started?.run) entranceRuns.set(started.run.runId, { host: due.host, count: due.count })
      } catch (error) {
        // Already running, or the holder already has a live run: nothing to remember, the next poll looks again.
        if (error.code === 'FULL_VERIFICATION_RUNNING' || (error.status === 409 && error.retryable)) { log.info?.(`[devpanel] the full verification is due on ${due.host} and already starting or running: ${error.message}`); return lastDeliveryCheck }
        refusedAt.set(due.host, due.count)
        log.warn?.(`[devpanel] the full verification due on ${due.host} was not started: ${error.message}`)
      }
      return lastDeliveryCheck
    })().catch((error) => { log.warn?.(`[devpanel] the full verification's delivery check failed: ${error.message}`); return null })
      .finally(() => { deliveryCheckRunning = null })
    return deliveryCheckRunning
  }

  /** The delivery check every `deliveryPollMs`, beside the one after each run's end (noteRunEnded). */
  function armDeliveries () {
    cancelDeliveries?.()
    cancelDeliveries = null
    if (stopped) return
    cancelDeliveries = clock.after(deliveryPollMs, () => { armDeliveries(); deliveryCheck() })
  }

  // --------------------------------------------------------------- the cycle

  /** Start a cycle and return a copy of its record as frozen; the cycle goes on in the background. */
  async function startCycle ({ trigger, by = null, deliveries = null, run = null, signal = null }) {
    // Every cycle is a Full verification playbook run's: no code path starts one without its run.
    if (!run?.runId) throw Object.assign(new Error('a full verification cycle starts only as a Full verification playbook run'), { status: 409, code: 'FULL_VERIFICATION_NEEDS_RUN' })
    if (running) throw Object.assign(new Error(`a full verification cycle is already running (${current.id})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', cycleId: current.id })
    // The scope, decided before anything is frozen or recorded: inputs that cannot be read refuse the cycle.
    let inputs
    try { inputs = await cycleInputs() } catch (error) { throw scopeUnreadable([{ path: null, code: error.code ?? null, message: error.message }]) }
    if (inputs.unreadable?.length) throw scopeUnreadable(inputs.unreadable)
    if (running) throw Object.assign(new Error(`a full verification cycle is already running (${current.id})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', cycleId: current.id })
    const s = readSettings()
    const timeZone = s?.timeZone ?? 'UTC'
    const date = localDate(clock.now(), timeZone)
    const record = {
      id: null, date, trigger, by, ...(deliveries ? { deliveries } : {}), timeZone,
      // The run that wraps this cycle (a Full verification playbook run, full-verification-run.mjs).
      run: { project: run.project, issueId: run.issueId, runId: run.runId },
      state: 'frozen', verdict: null, frozenAt: clock.iso(), seatsIdleAt: null, startedAt: null, endedAt: null,
      scope: { projects: cycleScope(inputs), decidedAt: clock.iso() },
      asked: [], waitingOn: [], projects: [], resumed: [], heldForOperator: [], leftPaused: [], refused: [], outcome: null, error: null
    }
    running = true
    current = record
    const control = { abort: new AbortController(), interrupted: null, notify: null, tasks: new Map(), pinned: null, snapshotInputs: new Map() }
    control.interrupted = new Promise((resolve, reject) => { control.notify = () => reject(new CycleInterrupted(record.interruption?.reason === 'stopped' ? 'the full verification was stopped' : 'the full verification reached its wait bound')) })
    control.interrupted.catch(() => {})
    controls.set(record, control)
    // A Stop of the wrapping run: the cycle ends as an interrupted cycle ends (settleInterruption, thaw, resume).
    if (signal) {
      // Only while the cycle can still be interrupted: once it handles its outcome or thaws, a Stop changes nothing of it.
      const stop = () => { if (['frozen', 'running'].includes(record.state)) interrupt(record, 'stop', { reason: 'stopped', by: signal.reason?.by ?? by }) }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    }
    try {
      // Never an id this process already gave a cycle: one whose cycle.json never landed would otherwise be reused, and a
      // late write of the older cycle would match the newer one's file (late-cycle-record-write).
      let ordinal = await rotate(date)
      while (issuedIds.has(`${date}.${ordinal}`)) ordinal++
      record.id = `${date}.${ordinal}`
      issuedIds.add(record.id)
      // The gates' inputs, from the same reading: each stage host resolved once and pinned (an unresolvable one is
      // refused as the cycle starts its stages), and what the cycle snapshots (unreadable: every write of the scope waits).
      pinnedHosts = new Map()
      control.pinned = pinnedHosts
      const unresolved = []
      // Only the hosts of stages this cycle drives: not one verified through its instances, nor one refused before it runs
      // (a release to a host with dynamic instances, an instance stage with no full suite, a release with no staging target).
      const eligibleInfras = new Map([...inputs.infras].filter(([, i]) => i && !i.error))
      const eligibleProtected = protectedHosts(eligibleInfras)
      const drives = (id, infra) => {
        if (!infra || infra.error) return false
        const entry = stageOf(id, infra)
        if (entry.verifiedThrough || !entry.stage || hostRefusal(entry, eligibleProtected)) return false
        return entry.mode === 'instance' ? Boolean(infra.testDrive?.modules?.instance?.fullSuite) : !targetMissing(infra)
      }
      for (const id of record.scope.projects) {
        const infra = inputs.infras.get(id)
        const ssh = drives(id, infra) ? infra.staging?.ssh : null
        if (!ssh?.hostRef || pinnedHosts.has(ssh.hostRef) || unresolved.some((u) => u.hostRef === ssh.hostRef)) continue
        try {
          pinnedHosts.set(ssh.hostRef, { hostRef: ssh.hostRef, ...(await resolveHost(ssh)) })
        } catch (error) { unresolved.push({ hostRef: ssh.hostRef, error: error.message }) }
      }
      const snapshotted = await Promise.resolve().then(() => snapshottedOf(record.scope.projects)).catch((error) => ({ repositories: [], worktrees: [], unknown: true, error: error.message }))
      record.scope.hosts = [...pinnedHosts.values()].map((h) => ({ hostRef: h.hostRef, host: h.host }))
      if (unresolved.length) record.scope.unresolvedHosts = unresolved
      record.scope.snapshotted = { repositories: snapshotted.repositories.length, unknown: Boolean(snapshotted.unknown), ...(snapshotted.error ? { error: snapshotted.error } : {}) }
      record.asked = await bounded(record, 'freeze', supervisor.freeze(record.id, { projects: record.scope.projects, hosts: [...pinnedHosts.values()], snapshotted })).catch((error) => {
        if (error instanceof CycleInterrupted) return []
        throw error
      })
      // Bounded too (note 001): a write that never settles cannot keep admission closed.
      await bounded(record, 'record', write(record)).catch((error) => { if (!(error instanceof CycleInterrupted)) throw error })
    } catch (error) {
      running = null
      current = null
      supervisor.thaw(record.id)
      // Not active any more: a page that read it active must hear so.
      if (record.id) changed(record)
      throw error
    }
    // The record as it stood when admission closed; the cycle goes on changing its own copy.
    const frozen = structuredClone(record)
    activeInputs = inputs
    // Clearing `running` changes what latest() reports (active), so it is announced like any write,
    // whatever became of the cycle's own last write or its announcement.
    running = cycle(record, inputs).catch((error) => log.warn?.(`[devpanel] full verification ${record.id} failed: ${error.message}`)).finally(() => { running = null; changed(record) })
    return frozen
  }

  /**
   * A cycle its bound interrupted (note 001): not run, no outcome. Its stage runs were asked to stop; they, pending stage
   * starts and checkpoint actions get `graceMs` to settle. Whatever is still in flight when admission opens is named on
   * the record and in the announcement: the freeze is never lifted silently while a write is in progress.
   */
  async function settleInterruption (record) {
    const until = clock.now() + graceMs
    const c = controlOf(record)
    const live = () => (record.projects ?? []).filter((e) => e.runId && e.issueId && supervisor.isActive?.(e.project, e.issueId))
    // Stage runs, and the cycle's own pending work (a stage start, an instance drive, a checkpoint, the outcome) get the grace.
    while ((live().length || c.tasks.size) && clock.now() < until) await wait(Math.min(pollMs, Math.max(1, until - clock.now())))
    for (const e of record.projects ?? []) {
      if (['running', 'starting'].includes(e.state)) Object.assign(e, { state: 'interrupted', verdict: e.verdict ?? null, coverageEstablished: false })
      else if (!e.state && !e.verdict && e.stage && !e.verifiedThrough) Object.assign(e, { state: 'not-run', verdict: null, coverageEstablished: false })
    }
    record.verdict = null
    // A bound reached inside the checkpoint chain keeps what the chain recorded; otherwise no outcome ran.
    record.outcome ??= { skipped: 'interrupted', committed: false }
    record.outcome.interrupted = true
    record.interruption.inFlight = [
      ...live().map((e) => ({ project: e.project, issueId: e.issueId, runId: e.runId, kind: 'stage-run' })),
      ...[...c.tasks.values()].map((t) => ({ kind: 'cycle-task', label: t.label, since: t.since })),
      ...supervisor.busy(),
      // A reading that does not answer within a second is named as unread, never awaited: admission opens next.
      ...(await Promise.race([Promise.resolve(supervisor.busyActions?.()).catch(() => []), new Promise((resolve) => setTimeout(() => resolve([{ kind: 'project-actions', unread: true }]), 1000))]) ?? [])
    ]
  }

  async function cycle (record, inputs) {
    try {
      // No write into a checkout it snapshots in flight, and no drive in flight on a host it drives on: a seat turn of a
      // contained run is not waited for (cycle-gates.mjs). Bounded from the freeze (note 001).
      const waitedFor = new Set()
      const disarmBusy = clock.after(Math.max(0, maxWait() - Math.max(0, clock.now() - Date.parse(record.frozenAt))), () => interrupt(record, 'busy'))
      try {
        if (record.interruption) throw new CycleInterrupted('interrupted')
        // A contained run holds nothing on staging while the cycle runs; what could not be removed is named.
        const held = await orInterrupted(record, Promise.resolve(supervisor.releaseIdle?.()).catch(() => []))
        if (held?.length) record.heldInstances = held
        for (;;) {
          if (stopped) throw new Error('full verification stopped while waiting for active runs to settle')
          if (record.interruption) throw new CycleInterrupted('interrupted')
          const actions = (await orInterrupted(record, Promise.resolve(supervisor.busyActions?.()).catch(() => []))) ?? []
          // Read after the awaited scan, and nothing is awaited between it and the transition to running below.
          const busy = [...supervisor.busy(), ...actions]
          if (!busy.length) break
          for (const b of busy) waitedFor.add(b.kind ?? b.phase ?? 'run')
          if (JSON.stringify(busy) !== JSON.stringify(record.waitingOn)) { record.waitingOn = busy; await orInterrupted(record, write(record)) }
          await orInterrupted(record, wait(pollMs))
        }
      } finally {
        disarmBusy?.()
      }
      record.waitingOn = []
      record.waited = { from: record.frozenAt, to: clock.iso(), ms: Math.max(0, clock.now() - Date.parse(record.frozenAt)), for: [...waitedFor] }
      record.seatsIdleAt = clock.iso()
      record.state = 'running'
      record.startedAt = clock.iso()
      // The stages come from the inputs the scope was decided from (startCycle), never a later reading.
      const infras = new Map()
      for (const id of inputs.projects) {
        const infra = inputs.infras.get(id)
        if (!infra?.error) infras.set(id, infra)
        record.projects.push(infra?.error ? { project: id, stage: null, verdict: 'red', refusal: { code: 'INFRASTRUCTURE_INVALID', message: infra.error } } : stageOf(id, infra))
      }
      // A host with dynamic instances is protected whole: no project's entry releases there.
      const protectedOnes = protectedHosts(infras)
      if (protectedOnes.size) record.protectedHosts = Object.fromEntries(protectedOnes)
      const drivable = (e) => e.stage && !e.verifiedThrough && !e.verdict
      // A framework one of whose pool instances is driven in this cycle waits for them: its entry may be derived from
      // theirs (deriveEntry). Unreadable projects' configuration: nothing is deferred, everything is driven as before.
      const config = inputs.config
      const pools = new Map()
      if (config) {
        for (const entry of record.projects.filter(drivable)) {
          const instances = poolMembers(entry.project, config).slice(1).filter((id) => record.projects.some((e) => e.project === id && drivable(e)))
          if (!config.get(entry.project)?.framework && instances.length) {
            Object.assign(entry, { state: 'deferred', derivation: { state: 'pending', instances } })
            pools.set(entry.project, instances)
          }
        }
      }
      // The scope gate: a stage the frozen reading left out of the scope is never started in this cycle, whatever the
      // configuration says later; it is refused with the reason that reading gave (TARGET_MISSING), else as outside the freeze.
      const inScope = new Set(record.scope?.projects ?? [])
      const unresolvedHost = (entry) => (record.scope?.unresolvedHosts ?? []).find((u) => u.hostRef === entry.host)
      const refusalOf = (entry) => hostRefusal(entry, protectedOnes) ?? (unresolvedHost(entry)
        ? { code: 'STAGE_HOST_UNRESOLVED', message: `the staging host ${entry.host} could not be resolved when the cycle froze (${unresolvedHost(entry).error}); its drives could not be pinned, so this stage is not started in this cycle` }
        : null) ?? (entry.mode === 'instance' && !infras.get(entry.project)?.testDrive?.modules?.instance?.fullSuite
        ? { code: 'FULL_SUITE_UNDECLARED', message: `${entry.project} runs on dynamic stage instances but declares no testDrive.modules.instance.fullSuite: the whole suite has no instance command, and the base instance is never used instead` }
        : null) ?? (record.scope && !inScope.has(entry.project)
        ? (entry.mode !== 'instance' && targetMissing(infras.get(entry.project))
            ? { code: 'TARGET_MISSING', message: `${TARGET_MISSING} (staging): read when the cycle froze, so this stage stays out of this cycle whatever the configuration says now` }
            : { code: 'OUTSIDE_FREEZE_SCOPE', message: `${entry.project} was not in this cycle's scope when it froze, so its stage is not started in this cycle` })
        : null)
      for (const entry of record.projects.filter((e) => drivable(e) && e.state !== 'deferred')) {
        const refusal = refusalOf(entry)
        if (refusal) Object.assign(entry, { state: 'refused', verdict: 'red', refusal, coverageEstablished: false })
      }
      await bounded(record, 'record', write(record))
      const runOne = (entry) => entry.mode === 'instance' ? runInstanceStage(record, entry, infras.get(entry.project)) : runStage(record, entry, protectedOnes)
      const hosts = new Map()
      for (const entry of record.projects.filter((e) => drivable(e) && e.state !== 'deferred')) hosts.set(entry.host, [...(hosts.get(entry.host) ?? []), entry])
      // One stage at a time per staging host; hosts side by side (drive slots and instance slots still decide each drive).
      await Promise.all([...hosts.values()].map(async (entries) => {
        for (const entry of entries) {
          if (record.interruption) { if (!entry.state) Object.assign(entry, { state: 'not-run', verdict: null, coverageEstablished: false }); continue }
          await bounded(record, `stage ${entry.project}`, runOne(entry)).catch((error) => {
            if (!(error instanceof CycleInterrupted)) throw error
          })
        }
      }))
      if (record.interruption) throw new CycleInterrupted('interrupted')
      // Then each deferred framework: derived from the instance entries whose snapshot materialized its checkout, or,
      // when none did, refused or driven exactly as it would have been.
      for (const [framework, instances] of [...pools].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (record.interruption) throw new CycleInterrupted('interrupted')
        const entry = record.projects.find((e) => e.project === framework)
        // Its lookup, derivation and refusal write are bounded like its drive (note 001).
        const next = await bounded(record, `deferred ${framework}`, (async () => {
          const dir = await Promise.resolve().then(() => projectPathOf(framework)).catch(() => null)
          const checkouts = dir ? [dir, await fs.realpath(dir).catch(() => dir)] : []
          const sources = record.projects.filter((e) => instances.includes(e.project) && (e.snapshot?.links ?? []).some((l) => checkouts.includes(l.owner)))
          if (sources.length) { await deriveEntry(record, entry, sources, checkouts); return 'derived' }
          delete entry.state
          entry.derivation = { state: 'not-derived', instances, reason: `no instance entry of this cycle has a snapshot that materializes ${framework}'s checkout, so it is driven itself` }
          const refusal = refusalOf(entry)
          if (refusal) { Object.assign(entry, { state: 'refused', verdict: 'red', refusal, coverageEstablished: false }); await write(record); return 'refused' }
          return 'drive'
        })())
        if (next !== 'drive') continue
        if (record.interruption) throw new CycleInterrupted('interrupted')
        await bounded(record, `stage ${entry.project}`, runOne(entry))
      }
      // Every entry that is not verified through its instances counts, a project whose
      // configuration could not be read included: one red entry makes the cycle red.
      const judged = record.projects.filter((e) => !e.verifiedThrough)
      record.verdict = judged.some((e) => e.verdict !== 'green') ? 'red' : judged.length ? 'green' : 'no-stages'
    } catch (error) {
      if (!record.interruption) {
        record.error = error.message
        record.verdict = 'red'
      }
    } finally {
      // The outcome is handled while admission is still closed, so no run delivers into a checkout
      // the bump commits. It never throws: admission always reopens after it.
      // Bounded like every other frozen await (the checkpoint chain, its after-commit comparisons, the record writes):
      // at the bound the cycle settles as interrupted and admission opens, whatever the outcome still does.
      // What changed since the last verification: information only, on a bound of its own (never the cycle's).
      if (!record.interruption) await recordChanges(record)
      if (!record.interruption) await bounded(record, 'outcome', outcome(record)).catch((error) => { if (!(error instanceof CycleInterrupted)) record.error ??= `outcome: ${error.message}` })
      if (record.interruption) await settleInterruption(record)
      seal(record)
      record.state = 'resuming'
      supervisor.thaw(record.id)
      // After the thaw no write is awaited unbounded: a write stalled since before the bound holds the record's chain, and
      // the later writes (this one, the end below) still land after it, in order, whenever it settles (late-cycle-record-write).
      await settleWrite(record)
      // Bounded (late-cycle-record-write): a resume that stalls never holds back the end's record or its announcement. One
      // that settles later is written then, into this cycle's own file.
      const resuming = resumeFrozen(record, { scope: record.scope?.projects ?? null }).catch((error) => { record.error ??= `resuming: ${error.message}` })
      let disarmResume = null
      const resumeBound = new Promise((resolve) => { disarmResume = clock.after(resumeMs, () => resolve(TIMED_OUT)) })
      const resumed = await Promise.race([resuming, resumeBound])
      disarmResume?.()
      if (resumed === TIMED_OUT) {
        record.resume = { timedOut: true, boundSeconds: Math.round(resumeMs / 1000), pending: resumingNow.get(record) ?? null }
        resuming.then(() => settleWrite(record))
      }
      activeInputs = null
      pinnedHosts = new Map()
      record.state = record.interruption ? 'interrupted' : record.error ? 'failed' : 'ended'
      record.endedAt = clock.iso()
      // Owed to the top-level supervisor until it was told, so a restart in between still tells it (announcePending).
      record.announce = 'pending'
      await settleWrite(record)
      await announce(record)
    }
  }

  /**
   * Tell the top-level supervisor that a cycle ended (verification-ended), once: the record says it is owed
   * (`announce: 'pending'`) until a delivery succeeded, then `delivered` with `announcedAt`. Nothing it does can fail
   * the cycle; without a listener the notice stays owed.
   */
  async function announce (record) {
    if (!onEnded || record.announce !== 'pending') return false
    // The file that holds this cycle now: cycle.json, or the cycle.<n>.json a later cycle of its date rotated it to.
    // Each step bounded: a listener or a record write that stalls leaves the notice owed, never the cycle running.
    const file = await within(recordFileOf(record).catch(() => null), ANNOUNCE_MS)
    try {
      const told = await within(Promise.resolve(onEnded(endedNotice(record, file === TIMED_OUT ? null : file))), ANNOUNCE_MS)
      if (told === TIMED_OUT) throw new Error(`no answer within ${ANNOUNCE_MS / 1000} s; it stays owed`)
    } catch (error) {
      log.warn?.(`[devpanel] the end of full verification ${record.id} could not be announced: ${error.message}`)
      return false
    }
    Object.assign(record, { announce: 'delivered', announcedAt: clock.iso() })
    const recorded = await within(writeRecord(record).catch((error) => log.warn?.(`[devpanel] the announcement of full verification ${record.id} could not be recorded: ${error.message}`)), ANNOUNCE_MS)
    if (recorded === TIMED_OUT) log.warn?.(`[devpanel] the announcement of full verification ${record.id} is still being recorded after ${ANNOUNCE_MS / 1000} s; the cycle ends meanwhile`)
    return true
  }

  /** The file holding a cycle's record, found by its id among its date's cycle.json and cycle.<n>.json; null when none does. */
  async function recordFileOf (record) {
    for (const name of await fs.readdir(path.join(verificationDir, record.date)).catch(() => [])) {
      if (!/^cycle(\.\d+)?\.json$/.test(name)) continue
      const file = path.join(verificationDir, record.date, name)
      const onDisk = await fs.readFile(file, 'utf8').then(JSON.parse, () => null)
      if (onDisk?.id === record.id) return file
    }
    return null
  }

  /** Write a record back to the file it was read from (cycle.json, or an earlier cycle.<n>.json of its date): one of its cycle's sequenced writes. */
  async function writeRecord (record) {
    await write(record)
  }

  /** What the top-level supervisor is told when a cycle ended: its outcome, the file its record is in and where each entry's evidence is. */
  function endedNotice (record, file = null) {
    const runIds = (list) => (list ?? []).map((c) => c.runId)
    return {
      cycleId: record.id, date: record.date, trigger: record.trigger, by: record.by, state: record.state, verdict: record.verdict, error: record.error ?? null,
      record: file ?? path.join(verificationDir, record.date, 'cycle.json'),
      outcome: {
        bump: record.outcome?.bump ? { chain: record.outcome.bump.chain.map((s) => ({ project: s.project, args: s.args, status: s.status, versionAfter: s.versionAfter ?? null, afterCommit: s.afterCommit?.state ?? null })), failed: record.outcome.bump.failed ?? null } : null,
        // A green cycle commits only what it tested: false when a pool's checkpoints were withheld, a step failed or none ran.
        committed: record.outcome?.committed === true,
        withheld: (record.outcome?.bump?.withheld ?? []).map((w) => ({ framework: w.framework, members: w.members, moved: w.moved })),
        untestedCommitted: record.outcome?.bump?.untestedCommitted ?? [],
        issues: (record.outcome?.issues ?? []).map((i) => ({ project: i.project, issueId: i.issueId, name: i.name })),
        reason: record.outcome?.reason ?? null,
        flaky: (record.outcome?.flaky ?? []).map((i) => ({ project: i.project, issueId: i.issueId, noted: i.noted === true }))
      },
      projects: record.projects.map((e) => ({
        project: e.project, stage: e.stage ?? null, mode: e.mode ?? null, verdict: e.verdict ?? null, refusal: e.refusal?.code ?? null, incomplete: e.incomplete?.reason ?? null,
        instance: e.instance?.name ?? null, evidence: e.evidence?.dir ?? e.runDir ?? null, coverageEstablished: e.coverageEstablished === true,
        flaky: (e.flaky ?? []).map((f) => ({ command: f.command, test: f.test })), rerun: e.rerun ? { state: e.rerun.state, reason: e.rerun.reason ?? e.rerun.outcome ?? null } : null,
        snapshotDuringEdits: e.snapshotDuringEdits ?? null,
        ...(e.snapshotDuringEdits ? { movingPaths: movingPaths(e.snapshotMotion), newestChangeAt: e.snapshotMotion?.newest?.at ?? null } : {}),
        recheck: e.recheck?.state ?? null,
        commitWithheld: Boolean(e.commitWithheld),
        // A framework entry derived from instance entries of this cycle (deriveEntry): which, and which of them were not green.
        derived: e.derived ? { from: e.derived.from.map((f) => f.project), red: e.derived.red.map((r) => ({ project: r.project, reason: r.reason })), unmaterialized: e.derived.unmaterialized?.total ?? 0 } : null,
        covered: e.coverageEstablished ? runIds(e.coverage?.covered) : [],
        stillCounting: [...(e.coverageEstablished ? [] : runIds(e.coverage?.covered)), ...runIds(e.coverage?.indeterminate), ...runIds(e.coverage?.notShipped)]
      })),
      next: 'The cycle resolved no issue. Its evidence (selftest report, project log, browser-check report) stays under each entry\'s evidence directory; an issue whose only open item is a pending live verification of a covered run may be settled from it, by you, with a disposition naming that evidence.'
    }
  }

  /** An entry's full check as the record keeps it; `parsed` names the failures each failed command's own output names. */
  const checkRecord = (check, parsed) => ({
    dir: check.result?.dir ?? null, result: check.result?.result ?? null, gating: check.gating, baseline: check.baseline ?? null, baseCommit: check.baseCommit ?? null, files: check.files ?? {},
    newFailures: [...(check.selftest?.newFailures ?? []), ...(check.failures?.newFailures ?? [])].map((f) => ({ command: f.command, test: f.test })),
    failingTests: failingTestsOf(check, parsed),
    ...(check.flakyAgain?.length ? { flakyAgain: check.flakyAgain } : {}),
    selftestVerdict: check.selftest?.verdict ?? null,
    selftestReason: check.selftest?.reason ?? null,
    unread: (check.selftest?.unread ?? []).map((u) => ({ command: u.command, reason: u.reason })),
    failedCommands: (check.result?.commands ?? []).filter((c) => !c.passed).map((c) => ({ id: c.id, exitCode: c.exitCode ?? null, timedOut: c.timedOut === true, log: c.log ?? null, stderr: c.stderr ?? null })),
    ...((check.result?.skipped ?? []).length ? { skipped: check.result.skipped.map((s) => ({ id: s.id, reason: s.reason })) } : {})
  })

  /** The failures a failed drive's commands name in their own output, for the commands no comparison judged. */
  const parsedFailures = (runDir, check) => check?.result?.result === 'failed'
    ? failureFingerprints({ runDir, check: check.result, target: { commands: (check.result.commands ?? []).map((c) => ({ id: c.id, required: c.required })) } }).catch(() => [])
    : []

  /**
   * Whether the checkouts were moving around the snapshot (AC: snapshotDuringEdits): the newest change among the
   * changed paths, those changed within the window before it, those that differ between the two readings. A reading
   * that failed leaves it unknown (null). No verdict reads it.
   */
  function noteMotion (entry, before, after, extra = {}) {
    if (!before || before.error || !after || after.error) {
      entry.snapshotMotion = { error: before?.error ?? after?.error ?? 'no reading after the snapshot', ...extra }
      entry.snapshotDuringEdits = null
      return
    }
    entry.snapshotMotion = { ...motionOf({ before, after, windowMs: motionWindowMs }), ...extra }
    entry.snapshotDuringEdits = entry.snapshotMotion.moving
  }

  /**
   * The reading just after the snapshot as the change list needs it (cycleChanges): per checkout its HEAD then and the
   * paths git status listed (uncommitted). Nothing else reads it.
   */
  async function noteSnapshotState (entry, after) {
    if (!after?.checkouts || after.error) { entry.atSnapshot = { error: after?.error ?? 'no reading after the snapshot' }; return }
    const checkouts = []
    for (const c of after.checkouts) {
      if (c.error) { checkouts.push({ checkout: c.checkout, error: c.error }); continue }
      const paths = Object.keys(c.paths ?? {}).sort()
      checkouts.push({ checkout: c.checkout, head: await Promise.resolve().then(() => headOf(c.checkout)).catch(() => null), uncommitted: boundedPaths(paths) })
    }
    entry.atSnapshot = { readAt: typeof after.at === 'number' ? new Date(after.at).toISOString() : clock.iso(), checkouts }
  }

  /**
   * The change list (cycleChanges) on its own bound, `changesMs` on the cycle's clock: whatever happens it never
   * interrupts the cycle. A throw or the bound records `changes.error`; a computation left behind cannot write the record.
   */
  async function recordChanges (record) {
    let disarm = null
    const timedOut = new Promise((resolve) => { disarm = clock.after(changesMs, () => resolve(TIMED_OUT)) })
    try {
      const compute = changesOf ?? (async (r) => cycleChanges({ record: r, records: (await cycleRecords(verificationDir)).filter((x) => x.id !== r.id), projectPathOf, listIssues: (p, o) => issues.listIssues(p, o), listHomes: issues.listRunHomes ? (p) => issues.listRunHomes(p) : null, clock }))
      const result = await Promise.race([Promise.resolve().then(() => compute(record)), timedOut])
      record.changes = result === TIMED_OUT ? { error: `not computed within ${Math.round(changesMs / 1000)} s; the cycle went on without it` } : result
    } catch (error) {
      record.changes = { error: error.message }
    } finally {
      disarm?.()
    }
  }

  /** An entry's snapshot as the record keeps it, with where it lives so a later comparison needs nothing from memory. */
  const snapshotOf = async ({ workspace, policy, projectDir }) => ({
    baseCommit: workspace.baseCommit ?? null, base: workspace.base ?? null,
    ...(workspace.baseCommit ? await Promise.resolve().then(() => recordSnapshot({ workspace, policy, projectDir })).catch((error) => ({ recordError: error.message })) : {})
  })

  const pick = (coverage) => coverage && !coverage.error
    ? { basis: coverage.basis ?? null, covered: coverage.covered ?? [], indeterminate: coverage.indeterminate ?? [], notShipped: coverage.notShipped ?? [] }
    : coverage?.error ? { error: coverage.error, covered: [], indeterminate: [], notShipped: [] } : null

  /**
   * A stage on a host with dynamic instances: no run, no release. The cycle snapshots the project's
   * development checkout (gitWorktreeProvider, as a run's working-tree base, under the delivery locks),
   * reads which delivered runs that snapshot covers, drives the full suite on an instance of its own
   * (runChecks takes an instance slot of testDrive.maxInstances, waiting for one, and creates it from
   * the snapshot) and always destroys what the drive id holds and releases the snapshot, however it ended.
   * Everything the instance produced stays in the drive's directory under the cycle record.
   */
  async function runInstanceStage (record, entry, infra) {
    const suite = infra.testDrive.modules.instance.fullSuite
    const driveId = driveIdOf(record.id, entry.project)
    const home = path.join(verificationDir, record.date, record.id, entry.project)
    const target = instanceCycleTarget(infra, cycleInstanceName(record.id, entry.project))
    Object.assign(entry, { state: 'starting', driveId, runDir: home, recordFile: 'drive.json', startedAt: clock.iso(), instance: { name: target.stageInstance.name, root: target.stageInstance.root } })
    let workspace = null
    let projectDir = null
    try {
      await fs.mkdir(home, { recursive: true })
      const resolution = await resolve('deployment', { root: configRoot, runOptions: { environment: 'staging' }, projectId: entry.project })
      if (!resolution.ok) throw Object.assign(new Error(resolution.errors.map((e) => `${e.field}: ${e.message}`).join('; ')), { code: 'CONFIGURATION_INVALID' })
      const resolved = resolution.resolved
      projectDir = await projectPathOf(entry.project)
      // Always the tree as it stands, uncommitted deliveries included, whatever base the project's runs take (`head`, a commit).
      const policy = { ...(resolved.workspace ?? {}), base: 'working-tree', requireCleanBase: false, selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, store: gitStoreDir(entry.project), nested: hostSettings().nestedRepositories }
      // A reading of the checkouts the snapshot reads, just before and just after it: was somebody editing them?
      const before = await readMotion({ projectDir, policy }).catch((error) => ({ error: error.message }))
      // Interrupted while it resolved or read (late-cycle-work): nothing is provisioned after the bound.
      if (record.interruption || signalOf(record)?.aborted) throw new CycleInterrupted('interrupted before provisioning')
      // The candidate: the development checkout as it stands now, as a run's working-tree base takes it.
      workspace = await provision({ projectPath: projectDir, runId: driveId, root: home, clock, policy, signal: signalOf(record) })
      // Recorded before anything else can throw, so the cleanup below finds and releases it.
      entry.workspace = { path: workspace.path, repository: workspace.repository ?? null }
      if (record.interruption || signalOf(record)?.aborted) throw new CycleInterrupted('interrupted while provisioning')
      const after = await readMotion({ projectDir, policy, extra: (workspace.symlinks?.owners ?? []).map((o) => o.owner?.path).filter(Boolean) }).catch((error) => ({ error: error.message }))
      noteMotion(entry, before, after)
      await noteSnapshotState(entry, after)
      Object.assign(entry, { workspace: { path: workspace.path, repository: workspace.repository ?? null }, snapshot: await snapshotOf({ workspace, policy, projectDir }), snapshotAt: clock.iso(), state: 'running' })
      snapshotInputsOf(record)?.set(entry.project, { projectDir, policy, root: home, runId: driveId })
      await write(record)
      const records = await cycleRecords(verificationDir)
      const counting = (await deliveryCounts({ stages: [{ host: entry.host, stage: entry.stage, projects: [entry.project] }], deliveriesOf, records, threshold: 0 }).catch(() => [{ runs: null }]))[0].runs
      entry.coverage = pick(await Promise.resolve().then(() => coverageOf({ project: entry.project, projectPath: projectDir, snapshotPath: workspace.path, snapshotAt: entry.snapshotAt, candidates: counting?.map((r) => r.runId) ?? null }))
        .catch((error) => ({ error: error.message })))
      await write(record)
      // Interrupted while it read what the snapshot covers (late-cycle-work): no drive is begun after the bound. Nothing
      // is awaited between this check and the drive's start.
      if (record.interruption || signalOf(record)?.aborted) throw new CycleInterrupted('interrupted before the drive')
      const check = await fullVerificationDrive({ target, workspace, runDir: home, runId: driveId, project: entry.project, stage: entry.stage, verificationDir, clock, mode: 'instance', ...(drive ? { drive } : {}),
        signal: signalOf(record), resolved: pinOf(record, infra.staging?.ssh?.hostRef),
        onDriveWait: async (w) => {
          if (w.phase === 'start') entry.waiting = { reason: w.reason, since: w.from }
          else { entry.waits = [...(entry.waits ?? []), { reason: entry.waiting?.reason ?? null, from: w.from, to: w.to }]; delete entry.waiting }
          await write(record).catch(() => {})
        } })
      await writeJson(path.join(home, 'drive.json'), { driveId, cycleId: record.id, project: entry.project, fullVerification: { check } })
      const suiteRan = await suiteRanOf({ runDir: home, check: check.result, target, suiteId: suite.test.id })
      const notOnInstance = await notOnInstanceOf({ runDir: home, check: check.result, target })
      const incomplete = infra.testDrive.modules.browser && !suite.browser
        ? { reason: 'BROWSER_CHECKS_UNBOUND', message: 'the project declares browser checks (testDrive.modules.browser) but modules.instance.fullSuite.browser names no whole browser run on an instance, so they did not run' }
        : null
      const reports = [...target.commands, ...(target.finallyCommands ?? [])].filter((c) => c.report).map((c) => c.id)
      Object.assign(entry, {
        state: 'settled', endedAt: clock.iso(),
        instance: { ...entry.instance, ...(check.result?.stageInstance ?? {}) },
        check: { ...checkRecord(check, await parsedFailures(home, check)), notOnInstance },
        suiteRan,
        browser: suite.browser ? 'declared' : incomplete ? 'unbound' : 'not-declared',
        evidence: { dir: path.join(home, check.result?.dir ?? DRIVE_DIR), files: Object.keys(await driveFiles(home, check.result)).sort(), selftestReports: reports, browser: suite.browser ? [suite.browser.id] : [], collectors: (target.finallyCommands ?? []).map((c) => c.id) },
        ...(incomplete ? { incomplete } : {}),
        verdict: incomplete ? 'incomplete' : check.gating === 'passed' ? 'green' : 'red'
      })
      // Before the finally below destroys the instance: each failed test alone on it (full-verification-rerun.mjs).
      if (entry.verdict !== 'green' && (record.interruption || signalOf(record)?.aborted)) entry.rerun = { state: 'interrupted', reason: RERUN_INTERRUPTED }
      else if (entry.verdict !== 'green') {
        await rerunFailed(record, { entry, infra, check, target, home, driveId, workspace })
        if (entry.rerun?.state === 'ran') await writeJson(path.join(home, 'drive.json'), { driveId, cycleId: record.id, project: entry.project, fullVerification: { check, rerun: entry.rerun } })
      }
    } catch (error) {
      if (cutByInterruption(error)) Object.assign(entry, { state: 'interrupted', verdict: null, interrupted: { at: clock.iso(), reason: error.message } })
      else Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: error.code ?? null, status: error.status ?? null, message: error.message } })
    } finally {
      // Only a drive whose whole suite ran proves the deliveries its snapshot holds (verification-trigger.mjs).
      entry.coverageEstablished = Boolean(entry.suiteRan) && entry.verdict !== 'incomplete' && entry.state === 'settled'
      const destroyed = await Promise.resolve().then(() => destroyInstances(driveId, { reason: 'cycle-ended', clock })).catch((error) => [{ name: entry.instance.name, passed: false, error: error.message }])
      const mine = (destroyed ?? []).find((d) => d?.name === entry.instance.name)
      entry.instance = { ...entry.instance, destroyed: mine ? { passed: mine.passed, at: mine.at ?? clock.iso(), ...(mine.error ? { error: mine.error } : {}) } : (entry.instance.destroyed ?? { passed: true, at: clock.iso(), held: false }) }
      if (workspace) {
        entry.workspace ??= { path: workspace.path, repository: workspace.repository ?? null }
        await Promise.resolve().then(() => releaseWorkspace({ ...workspace, projectPath: projectDir })).then(() => { entry.workspace.released = true }, (error) => { entry.workspace.retained = error.message })
      }
    }
    entry.endedAt ??= clock.iso()
    entry.durationMs = Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt))
    await write(record)
  }

  /**
   * A red or incomplete instance entry: rerun each failed test alone on the instance the suite used, before it is
   * destroyed, when rerunPlan allows it (full-verification-rerun.mjs); else record why not. One drive per command
   * (`checks/full-verification-rerun-<n>/`), with no load or restart: the instance is still this process's, so the
   * drive is not fresh and runs only the rerun and the collectors. Every test passed alone: the entry is green and
   * names its flaky tests, which leave their lines in the project's selftest history. Never throws: a rerun that
   * breaks leaves the entry as the suite left it.
   */
  async function rerunFailed (record, { entry, infra, check, target, home, driveId, workspace }) {
    const settings = rerunSettings(infra)
    try {
      const reports = check.result ? await readReports({ runDir: home, check: check.result, target }) : []
      const plan = rerunPlan({ settings, incomplete: Boolean(entry.incomplete), check, suiteRan: entry.suiteRan, suiteId: infra.testDrive.modules.instance.fullSuite.test.id,
        reports, baseFailed: check.baseFailed ?? null, previousFlaky: check.baseline?.flaky ?? [] })
      const bound = settings.maxTests ?? null
      if (plan.skip) { entry.rerun = { state: 'skipped', ...plan.skip, bound, ...(plan.reported !== undefined ? { reported: plan.reported } : {}) }; return }
      entry.rerun = { state: 'running', bound, reported: plan.reported, tests: [], drives: [] }
      await write(record).catch(() => {})
      for (const [i, group] of rerunCommands(plan.tests, settings).entries()) {
        // Interrupted meanwhile (late-cycle-work): no further rerun drive is begun; the entry stays as the suite left it.
        if (record.interruption || signalOf(record)?.aborted) { Object.assign(entry.rerun, { state: 'interrupted', reason: RERUN_INTERRUPTED }); return }
        const rerunTarget = { ...target, commands: [fill(group.command, target.stageInstance)] }
        const result = await (drive ?? runChecks)({ target: rerunTarget, revision: null, base: true, dirName: `${RERUN_DIR}-${i + 1}`, baseCommit: workspace.baseCommit, workspacePath: workspace.path, gitDir: workspace.gitDir ?? null, runDir: home, clock, runId: driveId,
          signal: signalOf(record), resolved: pinOf(record, infra.staging?.ssh?.hostRef) })
        const judged = judgeRerun({ drive: result, command: rerunTarget.commands[0], tests: group.tests, reports: await readReports({ runDir: home, check: result, target: rerunTarget }), target: rerunTarget })
        entry.rerun.drives.push({ dir: result.dir ?? null, command: group.command.id, result: result.result ?? null, at: result.at ?? clock.iso(), tests: group.tests.map((t) => t.test) })
        entry.rerun.tests.push(...judged.map((t) => ({ ...t, first: 'failed', dir: result.dir ?? null })))
      }
      const flaky = entry.rerun.tests.filter((t) => t.rerun === 'passed')
      Object.assign(entry.rerun, { state: 'ran', outcome: flaky.length === entry.rerun.tests.length ? 'all-passed' : 'some-not-passed' })
      if (flaky.length) {
        entry.flaky = flaky.map(({ command, test, module, dir }) => ({ command, test, ...(module ? { module } : {}), dir }))
        try {
          const dir = path.join(issues.ISSUES_DIR, entry.project, '.selftest-history')
          for (const line of flakyHistoryLines({ project: entry.project, driveId, flaky, suiteCheck: check.result, rerunAt: entry.rerun.drives.at(-1)?.at, baseCommit: workspace.baseCommit, at: clock.iso() })) await recordDrive(dir, line, { now: clock.now() })
        } catch (error) {
          entry.rerun.historyError = error.message
        }
      }
      if (entry.rerun.outcome === 'all-passed') entry.verdict = 'green'
    } catch (error) {
      entry.rerun = { ...(entry.rerun ?? {}), state: 'failed', error: error.message }
      delete entry.flaky
    }
  }

  async function runStage (record, entry, hosts = new Map()) {
    // What the freeze decided this stage is, before this function marks it a release.
    const frozen = { host: entry.host, stage: entry.stage, mode: entry.mode ?? 'release' }
    // Never a release to a host with dynamic instances, whoever asks.
    const refused = hostRefusal(entry, hosts)
    if (refused) {
      Object.assign(entry, { state: 'refused', verdict: 'red', refusal: refused, coverageEstablished: false })
      await write(record)
      return
    }
    entry.state = 'starting'
    entry.mode = 'release'
    try {
      const home = await issues.ensureRunHome(entry.project, record.date, report(entry))
      entry.issueId = home.id
      entry.runHome = home.path
      const runOptions = { environment: 'staging', fullVerification: true }
      const resolution = await resolve('deployment', { root: configRoot, runOptions, projectId: entry.project })
      if (!resolution.ok) throw Object.assign(new Error(resolution.errors.map((e) => `${e.field}: ${e.message}`).join('; ')), { code: 'CONFIGURATION_INVALID' })
      const blockers = resolution.resolved.liveExecution?.blockers ?? []
      if (blockers.length) throw Object.assign(new Error(blockers.map((b) => b.reason).join('; ')), { code: blockers.some((b) => b.reason === TARGET_MISSING) ? 'TARGET_MISSING' : 'NOT_LAUNCHABLE' })
      // The run takes its snapshot as it provisions: the readings go around that (before the start, and at the first
      // poll that shows its workspace), with the policy the run's provisioning uses (launch.mjs provisionRun).
      const resolved = resolution.resolved
      const policy = { ...(resolved.workspace ?? {}), selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, store: gitStoreDir(entry.project), nested: hostSettings().nestedRepositories }
      const projectDir = await Promise.resolve().then(() => projectPathOf(entry.project)).catch(() => null)
      const before = projectDir ? await readMotion({ projectDir, policy }).catch((error) => ({ error: error.message })) : { error: 'the project checkout could not be named' }
      let after = null
      // The last step before the start, after every awaited reading: the target and a fresh, complete protected-host read.
      await releaseGuard(entry, frozen, resolution.resolved, hosts)
      // Release scripts open their own SSH connections: the stage's host must still be the one pinned at the freeze.
      const pin = pinOf(record, entry.host)
      if (pin) {
        const now = await Promise.resolve().then(() => resolveHost(resolution.resolved.infrastructure?.staging?.ssh ?? { hostRef: entry.host })).catch((error) => ({ error: error.message }))
        if (now.host !== pin.host) throw Object.assign(new Error(`the staging host ${entry.host} resolves to ${now.host ?? `nothing (${now.error})`} now, not to ${pin.host} as when the cycle froze; not released`), { code: 'STAGE_HOST_MOVED' })
      }
      const started = await supervisor.start({ project: entry.project, issueId: home.id, playbookId: 'deployment', expectConfigHash: resolution.resolved.configHash, runOptions, configRoot, cycle: record.id, signal: signalOf(record) })
      Object.assign(entry, { runId: started.runId, runDir: path.join(home.path, 'runs', started.runId), state: 'running', startedAt: clock.iso() })
      // Registered just after the bound (interrupt() stopped only the entries that already had a run): asked to stop now.
      if (record.interruption || signalOf(record)?.aborted) {
        Promise.resolve(supervisor.stop?.({ project: entry.project, issueId: home.id, runId: started.runId })).catch(() => {})
        throw new CycleInterrupted('interrupted as the stage run registered; it was asked to stop')
      }
      await write(record)
      let run = null
      let readFailures = 0
      for (;;) {
        if (stopped) throw new Error('full verification stopped while waiting for stage run')
        if (record.interruption) throw new CycleInterrupted('interrupted while waiting for the stage run')
        run = await readRun(home.path, started.runId).catch(() => null)
        if (!run) {
          if (++readFailures >= 30 && !supervisor.isActive(entry.project, home.id)) throw new Error(`stage run ${started.runId} record could not be read`)
        } else {
          readFailures = 0
        }
        if (run?.workspace && !after && projectDir && !before.error) after = await readMotion({ projectDir, policy, extra: (run.workspace.symlinks?.owners ?? []).map((o) => o.owner?.path).filter(Boolean) }).catch((error) => ({ error: error.message }))
        if (run && !LIVE.includes(run.status) && !supervisor.isActive(entry.project, home.id)) break
        await wait(pollMs)
      }
      noteMotion(entry, before, after ?? { error: 'the run recorded no workspace, so there is no reading after its snapshot' }, { basis: 'around-run-provisioning' })
      await noteSnapshotState(entry, after ?? { error: before.error ?? 'the run recorded no workspace, so there is no reading after its snapshot' })
      if (run.workspace?.baseCommit && projectDir) {
        entry.snapshot = await snapshotOf({ workspace: run.workspace, policy, projectDir })
        snapshotInputsOf(record)?.set(entry.project, { projectDir, policy, root: path.join(verificationDir, record.date, record.id, entry.project), runId: driveIdOf(record.id, entry.project) })
      }
      const check = run.fullVerification?.check ?? null
      // The failures each failed command's own output names (the parser the baseline comparison uses),
      // for a command no comparison judged; an unreadable output names none.
      const parsed = await parsedFailures(entry.runDir, check)
      Object.assign(entry, {
        state: 'settled', status: run.status, outcome: run.outcome ?? null, blockedReason: run.blockedReason ?? null,
        release: run.release ? { status: run.release.status, environment: run.release.environment ?? null } : null,
        endedAt: run.endedAt ?? clock.iso(),
        check: check ? checkRecord(check, parsed) : null,
        verdict: stagedReleasePassed(run.release, run) && check?.gating === 'passed' ? 'green' : 'red',
        // What the release's snapshot carried (staging-coverage.mjs stagingRunCoverage, on the run's record).
        snapshotAt: run.startedAt ?? entry.startedAt,
        coverage: pick(run.release?.coverage)
      })
      // The released snapshot was tested only when its full drive ran every required command to an answer of its own
      // (no skip, timeout, signal or unavailable) and a selftest report parsed out of a report command's output.
      entry.suiteRan = check?.result ? await fullTierRanOf({ runDir: entry.runDir, check: check.result, selftest: check.selftest }) : null
      if (entry.verdict === 'red') entry.rerun = { state: 'skipped', reason: 'release-mode', message: 'a release-mode stage has no instance of the cycle\'s own to rerun a failed test on' }
      entry.coverageEstablished = Boolean(run.release?.status === 'completed' && entry.suiteRan)
    } catch (error) {
      if (cutByInterruption(error)) Object.assign(entry, { state: 'interrupted', verdict: null, interrupted: { at: clock.iso(), reason: error.message }, coverageEstablished: false })
      else Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: error.code ?? null, status: error.status ?? null, message: error.message }, coverageEstablished: false })
    }
    entry.durationMs = entry.startedAt ? Math.max(0, Date.parse(entry.endedAt ?? clock.iso()) - Date.parse(entry.startedAt)) : null
    await write(record)
  }

  /**
   * Before a release starts: the staging target the Deployment run is bound to (its resolved configuration, pinned by
   * expectConfigHash) must be the one the freeze decided (STAGE_DRIFTED otherwise), and a fresh, complete reading of
   * every project must show its host unprotected; a reading that cannot establish that declines it (STAGE_UNVERIFIABLE).
   * The hash binds the resolved configuration only, not where an installed release script sends what it releases.
   */
  async function releaseGuard (entry, frozen, resolved, hosts) {
    const actual = stageOf(entry.project, resolved.infrastructure ?? null)
    if (actual.verifiedThrough || actual.host !== frozen.host || actual.stage !== frozen.stage || (actual.mode ?? 'release') !== frozen.mode) {
      throw Object.assign(new Error(`the staging target changed since the freeze (${frozen.stage} on ${frozen.host} → ${actual.verifiedThrough ? `verified through its instances: ${actual.reason}` : `${actual.stage} on ${actual.host}`}); not released, the next cycle reads the new configuration`), { code: 'STAGE_DRIFTED' })
    }
    const unverifiable = (why) => Object.assign(new Error(`whether ${frozen.host} has dynamic stage instances cannot be established: ${why}; not released`), { code: 'STAGE_UNVERIFIABLE' })
    let fresh
    try { fresh = await cycleInputs() } catch (error) { throw unverifiable(`the configuration could not be read (${error.message})`) }
    if (fresh.unreadable?.length) throw unverifiable(`could not read ${fresh.unreadable.map((u) => `${u.path ?? '?'} (${u.code ?? 'error'})`).join(', ')}`)
    const broken = [...fresh.infras].filter(([, infra]) => infra?.error)
    if (broken.length) throw unverifiable(`the configuration of ${broken.map(([id]) => id).join(', ')} is invalid`)
    const now = new Map(hosts)
    for (const [host, projects] of protectedHosts(fresh.infras)) now.set(host, [...new Set([...(now.get(host) ?? []), ...projects])])
    const refusal = hostRefusal(entry, now)
    if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code })
  }

  /**
   * A framework entry derived from the instance entries whose snapshots materialized its checkout (`sources`): no
   * resolve, snapshot, instance, drive or run home of its own. Its verdict is derivedVerdict's; its deliveries are read
   * through the instances' copies of its checkout (viewReader), a path no copy held leaving a delivery indeterminate
   * (`not-materialized`). It has no snapshot, so its recheck reads no-snapshot and its commits are compared with the
   * instances' copies; otherwise it takes part in judging, the checkpoint chain and the red issues as a driven entry does.
   */
  async function deriveEntry (record, entry, sources, checkouts) {
    Object.assign(entry, { mode: 'derived', state: 'deriving', startedAt: clock.iso() })
    delete entry.derivation
    await write(record).catch(() => {})
    const { verdict, red } = derivedVerdict(sources)
    try {
      const snapshotAt = sources.map((s) => s.snapshotAt).filter(Boolean).sort()[0] ?? null
      const views = [...new Set(checkouts)].flatMap((checkout) => testedViews(checkout, entry.project, sources))
      const counting = (await deliveryCounts({ stages: [{ host: entry.host, stage: entry.stage, projects: [entry.project] }], deliveriesOf, records: await cycleRecords(verificationDir), threshold: 0 }).catch(() => [{ runs: null }]))[0].runs
      const coverage = pick(await Promise.resolve().then(() => coverageOf({ project: entry.project, projectPath: checkouts[0] ?? null, snapshotAt, candidates: counting?.map((r) => r.runId) ?? null, views }))
        .catch((error) => ({ error: error.message })))
      const unmaterialized = [...new Set((coverage?.indeterminate ?? []).filter((c) => c.reason === NOT_MATERIALIZED).flatMap((c) => c.paths ?? []))]
      Object.assign(entry, {
        state: 'settled',
        derived: {
          rule: 'green only when every instance entry it is derived from is green, settled, ran its whole suite and established coverage',
          from: sources.map((s) => ({ project: s.project, stage: s.stage ?? null, host: s.host ?? null, mode: s.mode ?? null, verdict: s.verdict ?? null, state: s.state ?? null, suiteRan: Boolean(s.suiteRan), coverageEstablished: s.coverageEstablished === true,
            driveId: s.driveId ?? null, runId: s.runId ?? null, evidence: s.evidence?.dir ?? s.runDir ?? null, links: (s.snapshot?.links ?? []).filter((l) => views.some((v) => v.at === l.path)).map((l) => ({ path: l.path, prefix: l.prefix })) })),
          red,
          unmaterialized: { paths: unmaterialized.slice(0, SHOWN_PATHS), total: unmaterialized.length }
        },
        verdict,
        snapshotAt,
        coverage,
        suiteRan: sources.every((s) => Boolean(s.suiteRan)),
        coverageEstablished: sources.every((s) => s.coverageEstablished === true) && Boolean(coverage) && !coverage.error
      })
    } catch (error) {
      Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: 'DERIVATION_FAILED', message: error.message }, coverageEstablished: false })
    }
    entry.endedAt = clock.iso()
    entry.durationMs = Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt))
    await write(record)
  }

  // ------------------------------------------------------------ the outcome

  /** Bump or open issues, by the verdict; recorded as `record.outcome`. Never throws. */
  async function outcome (record) {
    record.state = 'outcome'
    record.outcome = { verdict: record.verdict, committed: false, startedAt: clock.iso(), endedAt: null }
    await write(record).catch(() => {})
    try {
      if (record.verdict === 'green') await bump(record)
      else if (record.verdict === 'red') await openIssues(record)
      else record.outcome.reason = 'no stage was verified: nothing to bump and nothing red'
    } catch (error) {
      record.outcome.error = error.message
    }
    // After the checkpoint chain or the red issues: the flaky tests of every entry not red, never silent.
    await noteFlaky(record).catch((error) => { record.outcome.flakyError = error.message })
    record.outcome.endedAt = clock.iso()
    await write(record).catch(() => {})
  }

  /**
   * Every stage green: each framework's checkpoint with --minor, then each of its instances'
   * checkpoints (poolMembers: the framework first, instances by id), one at a time. The first
   * step that does not complete stops every later one.
   */
  async function bump (record) {
    const result = { chain: [], failed: null, notRun: [], versions: {}, withheld: [], untestedCommitted: [] }
    record.outcome.bump = result
    const projects = activeInputs?.config ?? await projectsConfig()
    const named = [...new Set([...projects.values()].map((p) => p.framework).filter((id) => id && projects.has(id)))].sort()
    // Only a pool the cycle verified is checkpointed: every member in its scope, which holds a pool only when one of its
    // members has a stage this cycle drives (cycleScope); any other pool is outside the freeze and never reaches the action.
    const scope = record.scope ? new Set(record.scope.projects) : null
    const frameworks = scope ? named.filter((f) => poolMembers(f, projects).every((m) => scope.has(m))) : named
    for (const framework of named.filter((f) => !frameworks.includes(f))) result.notVerified = [...(result.notVerified ?? []), { framework, members: poolMembers(framework, projects), reason: 'no member of this pool has a stage this cycle drives, so it is outside the freeze and not checkpointed' }]
    const allSteps = frameworks.flatMap((framework) => poolMembers(framework, projects).map((project, i) => ({ project, framework, args: i === 0 ? ['--minor'] : [] })))
    if (!allSteps.length) { result.reason = named.length ? 'no pool this cycle verified names a framework, so there is nothing to bump' : 'no project names a framework (framework: in projects/<id>.yaml), so there is nothing to bump'; return }
    // Before any checkpoint: every green entry's checkouts snapshotted again and compared with what it tested.
    const green = record.projects.filter((e) => !e.verifiedThrough && e.verdict === 'green')
    for (const entry of green) await bounded(record, `recheck ${entry.project}`, recheck(record, entry))
    await write(record).catch(() => {})
    const checkoutOf = async (project) => {
      const dir = await Promise.resolve().then(() => projectPathOf(project)).catch(() => null)
      return dir ? fs.realpath(dir).catch(() => dir) : null
    }
    const moved = green.filter((e) => ['moved', 'failed'].includes(e.recheck?.state))
    const withheld = new Set()
    for (const framework of frameworks) {
      const members = poolMembers(framework, projects)
      const memberCheckouts = (await Promise.all(members.map(checkoutOf))).filter(Boolean)
      // An entry concerns the pool when it is a member's, or its snapshot read a member's checkout (a framework linked in).
      const concerned = moved.filter((e) => members.includes(e.project) || (e.recheck.checkouts ?? []).some((c) => memberCheckouts.includes(c)))
      if (!concerned.length) continue
      withheld.add(framework)
      result.withheld.push({ framework, members, moved: concerned.map((e) => ({ project: e.project, state: e.recheck.state, ...(e.recheck.error ? { error: e.recheck.error } : {}), checkouts: e.recheck.moved ?? [] })) })
      for (const e of record.projects.filter((x) => members.includes(x.project) && !x.verifiedThrough)) {
        e.commitWithheld = { framework, at: clock.iso() }
        // AC3: a withheld cycle retires only the deliveries whose bytes the tested snapshot held (staging-coverage.mjs covered).
        if (e.coverage) e.coverage.retires = { rule: 'covered-only', reason: 'commit withheld: only the deliveries whose bytes the tested snapshot held are retired; the indeterminate ones keep counting', runIds: (e.coverage.covered ?? []).map((c) => c.runId) }
      }
    }
    const steps = allSteps.filter((s) => !withheld.has(s.framework))
    for (const [i, s] of steps.entries()) {
      // Interrupted meanwhile: nothing further is started (late-cycle-work).
      if (record.interruption) {
        result.notRun = steps.slice(i).map((n) => ({ project: n.project, framework: n.framework, args: n.args }))
        break
      }
      const checkout = await checkoutOf(s.project)
      const step = { project: s.project, framework: s.framework, action: 'checkpoint', args: s.args, status: 'running', versionBefore: await versionOf(s.project).catch(() => null), headBefore: checkout ? await headOf(checkout).catch(() => null) : null, startedAt: clock.iso() }
      result.chain.push(step)
      await write(record).catch(() => {})
      try {
        const operation = await bounded(record, `checkpoint ${s.project}`, runAction({ project: s.project, actionId: 'checkpoint', args: s.args, signal: signalOf(record) }))
        Object.assign(step, { operationId: operation?.id ?? null, status: operation?.status ?? 'failed', exitCode: operation?.exitCode ?? null })
        if (step.status !== 'completed') step.reason = operation?.error ?? (operation?.timedOut ? 'the action reached its deadline' : `the action ended ${step.status}${step.exitCode != null ? ` with exit code ${step.exitCode}` : ''}`)
      } catch (error) {
        Object.assign(step, { status: 'refused', reason: error.message, code: error.status ?? null })
      } finally {
        step.versionAfter = await versionOf(s.project).catch(() => null)
        // However the attempt ended: what it committed, against what was tested (approach (a)); reported, never reverted.
        await afterCommit(record, step, checkout)
      }
      step.endedAt = clock.iso()
      if (step.status !== 'completed') {
        result.failed = { project: s.project, reason: step.reason }
        result.notRun = steps.slice(i + 1).map((n) => ({ project: n.project, framework: n.framework, args: n.args }))
        break
      }
      if (step.versionAfter === step.versionBefore) step.unchanged = true
      result.versions[s.project] = step.versionAfter
    }
    record.outcome.committed = !withheld.size && result.chain.length > 0 && result.chain.length === steps.length && result.chain.every((s) => s.status === 'completed')
    if (withheld.size) record.outcome.commitWithheld = true
  }

  /**
   * The entry's checkouts snapshotted again with the policy that took its snapshot (a ref of its own, removed after)
   * and compared: the same commit, else the same tree, else the changed paths by the checkout owning them. A recheck
   * that cannot be made counts as moved (failed). An entry that took no snapshot has nothing to compare (no-snapshot).
   */
  async function recheck (record, entry) {
    const input = snapshotInputsOf(record)?.get(entry.project)
    const at = clock.iso()
    if (!entry.snapshot?.baseCommit) { entry.recheck = { at, state: 'no-snapshot', reason: 'the entry recorded no snapshot of its own; its commits are still compared with every tested view' }; return }
    if (!input) { entry.recheck = { at, state: 'failed', error: 'how the snapshot was taken is not known in this process' }; return }
    // Only this cycle's own cut of this entry is taken again (cross-cycle-checkpoint-input): anything else counts as moved.
    if (input.runId !== driveIdOf(record.id, entry.project)) { entry.recheck = { at, state: 'failed', error: `the snapshot input is not the one this cycle took for this entry (${input.runId})` }; return }
    const checkouts = await Promise.all(checkoutsOf(input.projectDir, entry.snapshot).map((c) => fs.realpath(c).catch(() => c)))
    let workspace = null
    const runId = `${input.runId}-recheck`
    const signal = signalOf(record)
    try {
      await fs.mkdir(input.root, { recursive: true })
      // Interrupted meanwhile (the outcome's bound): no new cut is begun, and the cut stops at its next Git command (late-cycle-work).
      if (record.interruption || signal?.aborted) throw new CycleInterrupted('interrupted before the recheck snapshot')
      workspace = await provision({ projectPath: input.projectDir, runId, root: input.root, clock, policy: input.policy, signal })
      if (workspace.baseCommit === entry.snapshot.baseCommit) entry.recheck = { at, state: 'unchanged', commit: workspace.baseCommit, checkouts }
      else {
        const diff = await compareSnapshots({ repository: entry.snapshot.repository, from: entry.snapshot.baseCommit, to: workspace.baseCommit, projectDir: input.projectDir, links: entry.snapshot.links ?? [] })
        entry.recheck = diff.sameTree ? { at, state: 'unchanged', headMoved: true, commit: workspace.baseCommit, checkouts } : { at, state: 'moved', commit: workspace.baseCommit, checkouts, moved: diff.moved }
      }
    } catch (error) {
      entry.recheck = { at, state: 'failed', error: error.message, checkouts }
    } finally {
      // Interrupted (the bound passed, admission may be open again): no removal or ref deletion is begun any more, since
      // either writes the repository the cycle no longer holds (late-cycle-work). What is left is named on the entry.
      const stopped = () => Boolean(record.interruption || signal?.aborted)
      if (workspace && stopped()) entry.recheck = { ...entry.recheck, left: { workspace: workspace.path, ref: `refs/devpanel/base/${runId}`, reason: 'the cycle was interrupted; nothing more is written into its repository' } }
      else {
        if (workspace) await Promise.resolve().then(() => releaseWorkspace({ ...workspace, projectPath: input.projectDir })).catch(() => {})
        if (workspace && entry.snapshot.repository && !stopped()) await forgetRef(entry.snapshot.repository, `refs/devpanel/base/${runId}`)
      }
    }
  }

  /**
   * A checkpoint attempt's commit compared with every tested view of its checkout (runtime/full-verification-snapshot.mjs
   * committedBeyond): untested paths are recorded on the step and in outcome.bump.untestedCommitted. A HEAD that cannot
   * be read is recorded as such and counted, never taken as clean.
   */
  async function afterCommit (record, step, checkout, { observedBy = null } = {}) {
    const by = observedBy ? { observedBy } : {}
    try {
      if (!checkout) throw new Error('the project checkout could not be named')
      const head = await headOf(checkout)
      if (step.headBefore && head === step.headBefore) { step.afterCommit = { state: 'no-commit', ...by }; return }
      step.afterCommit = { ...await compareCommit({ checkout, commit: head, headBefore: step.headBefore ?? null, views: [...testedViews(checkout, step.project, record.projects), ...followedViews(checkout, step.project, record.projects)], versionBefore: step.versionBefore ?? null, versionAfter: step.versionAfter ?? null }), ...by }
    } catch (error) {
      step.afterCommit = { state: 'unreadable', error: error.message, ...by }
    }
    const a = step.afterCommit
    if (a.state === 'unreadable' || a.state === 'incomparable' || (a.state === 'compared' && a.untested.total)) {
      const bumpRecord = record.outcome?.bump
      if (bumpRecord) {
        bumpRecord.untestedCommitted = [...(bumpRecord.untestedCommitted ?? []).filter((u) => u.project !== step.project),
          { project: step.project, state: a.state, commit: a.commit ?? null, paths: a.untested?.paths ?? [], total: a.untested?.total ?? null, ...(a.error ? { error: a.error } : {}) }]
      }
    }
  }

  /** An entry's failing tests with their excerpts: after a rerun only the tests that failed again (or whose rerun proved nothing); the flaky ones are named apart. */
  async function failuresOf (entry) {
    const failing = entry.rerun?.state === 'ran'
      ? entry.rerun.tests.filter((t) => t.rerun !== 'passed').map((t) => ({ command: t.command, test: t.test, basis: t.rerun === 'failed' ? 'failed-twice' : 'not-observed',
        message: t.rerun === 'failed' ? `Failed in the whole suite and again alone on the same instance (rerun in ${t.dir}).` : `Failed in the whole suite; its rerun alone proved nothing: ${t.why} (rerun in ${t.dir}).` }))
      : entry.check?.failingTests ?? []
    const out = []
    for (const f of failing) out.push({ ...f, excerpt: await excerptOf({ runDir: entry.runDir, dir: entry.check.dir, command: f.command, test: f.test, commands: entry.check.failedCommands ?? [] }) })
    return out
  }

  /** Any stage red: one new issue per red project, holding that cycle's failing tests, excerpts and run. */
  async function openIssues (record) {
    const out = []
    record.outcome.issues = out
    // The first cycle of a date names its issues by the date; a later one by its id, in the date's place: an issue's
    // id is a slug of the name's beginning (issues.js slugify) and one id opens once a day, so an id at the name's
    // end was cut off and the later cycle's issue was refused as already opened.
    const later = Number(record.id.split('.').pop()) > 1
    // An incomplete entry (declared browser checks with no instance command) is not green either: it gets its issue.
    for (const entry of record.projects.filter((e) => !e.verifiedThrough && ['red', 'incomplete'].includes(e.verdict))) {
      const stage = entry.stage ?? 'configuration'
      const name = `Full verification ${later ? record.id : record.date}: ${entry.project} red on ${stage}`
      const item = { project: entry.project, stage, name, runId: entry.runId ?? null, issueId: null, failingCount: 0, attachments: [] }
      out.push(item)
      try {
        // A derived entry's failures are those of the instance entries it is derived from that are not green, each named with its entry.
        const sources = entry.derived ? record.projects.filter((e) => entry.derived.red.some((r) => r.project === e.project)) : [entry]
        const failures = []
        for (const source of sources) failures.push(...(await failuresOf(source)).map((f) => (entry.derived ? { ...f, from: { project: source.project, driveId: source.driveId ?? null, runId: source.runId ?? null } } : f)))
        const unread = sources.flatMap((source) => (source.check?.unread ?? []).map((u) => (entry.derived ? { ...u, command: `${source.project}: ${u.command}` } : u)))
        const flaky = entry.flaky ?? []
        item.failingCount = failures.length
        if (flaky.length) item.flaky = flaky.map((f) => `${f.command}: ${f.test}`)
        const parts = failures.length || unread.length || flaky.length ? failureAttachments({ name, failures, unread, flaky, maxBytes: maxAttachmentBytes }) : []
        const changes = changesSection(changeList(record), { record, projects: [entry.project, ...(entry.derived?.from ?? []).map((f) => f.project)] })
        const issue = await issues.createIssue(entry.project, {
          input: redIssueReport({ record, entry, name, stage, failures, unread, flaky, parts, changes }),
          openedBy: { user: 'engine', from: { project: entry.project, runId: entry.runId ?? null, via: 'full-verification', cycle: record.id } }
        })
        item.issueId = issue?.id ?? null
        for (const part of parts) {
          try {
            await issues.addStepFile(entry.project, item.issueId, '000', part.name, Buffer.from(part.text, 'utf8'))
            item.attachments.push(part.name)
          } catch (error) {
            item.error = `${item.error ? `${item.error}; ` : ''}${part.name} could not be attached: ${error.message}`
          }
        }
      } catch (error) {
        item.error = `${item.error ? `${item.error}; ` : ''}${error.message}`
      }
      await write(record).catch(() => {})
    }
  }

  /**
   * The flaky tests of every entry that is not red (a red one names them in its issue): a note on the project's open
   * flaky-test issue (openedBy.from.subject 'flaky-tests', open, no disposition), else a new one. Recorded as
   * `record.outcome.flaky`.
   */
  async function noteFlaky (record) {
    const entries = record.projects.filter((e) => !e.verifiedThrough && e.verdict !== 'red' && e.flaky?.length)
    if (!entries.length) return
    const out = []
    record.outcome.flaky = out
    const later = Number(record.id.split('.').pop()) > 1
    for (const entry of entries) {
      const name = `Full verification ${later ? record.id : record.date}: flaky tests in ${entry.project}`
      const item = { project: entry.project, issueId: null, noted: false, tests: entry.flaky.map((f) => `${f.command}: ${f.test}`) }
      out.push(item)
      try {
        const blocks = []
        for (const f of entry.flaky) {
          const excerpt = await excerptOf({ runDir: entry.runDir, dir: entry.check?.dir, command: f.command, test: f.test, commands: entry.check?.failedCommands ?? [] })
          blocks.push(failureBlock({ ...f, basis: 'flaky', message: `Failed in the whole suite, passed when rerun alone on the same instance (rerun in ${f.dir}).`, excerpt }))
        }
        const text = [`# ${name}`, '',
          `The full verification ${record.id} found ${entry.flaky.length} ${plural(entry.flaky.length, 'test', 'tests')} of ${entry.project} that failed in the whole suite on ${entry.stage} and passed when rerun alone on the same instance. They did not make the stage red (the entry reads ${entry.verdict}). Each is recorded in issues/${entry.project}/.selftest-history/ as a failure and a pass on one tree, so the unstable classification sees it.`, '',
          `- Cycle: \`${record.id}\` (record \`issues/.verification/${record.date}/cycle.json\`)`,
          `- Drive: \`${entry.driveId}\` on stage instance \`${entry.instance?.name ?? 'none'}\`; evidence \`${entry.runDir}\``, '',
          `## Flaky tests (${entry.flaky.length})`, '', ...blocks].join('\n')
        const open = (await issues.listIssues(entry.project)).find((i) => i.openedBy?.from?.via === 'full-verification' && i.openedBy.from.subject === 'flaky-tests' && (i.status ?? 'open') === 'open' && !i.disposition && !i.archived)
        if (open) {
          await issues.createEngineNote(entry.project, open.id, { name: 'flaky-tests', text, invocationId: `full-verification:${record.id}:flaky` })
          Object.assign(item, { issueId: open.id, noted: true })
        } else {
          const issue = await issues.createIssue(entry.project, { input: text, openedBy: { user: 'engine', from: { project: entry.project, runId: null, via: 'full-verification', cycle: record.id, subject: 'flaky-tests' } } })
          Object.assign(item, { issueId: issue?.id ?? null, name })
        }
      } catch (error) {
        item.error = error.message
      }
      await write(record).catch(() => {})
    }
  }

  // The run each cycle is resuming now, named on its record when the resumes outlive their bound.
  const resumingNow = new WeakMap()
  /**
   * Resume every run of an issue or a run home the freeze paused; one where an operator's pause was
   * pending as well stays paused for that operator. Refusals are recorded, never retried.
   */
  /**
   * Resume the runs paused as full-verification. At a cycle's end (`scope`) only those of its scope: a pause of a
   * project outside it, left by an earlier cycle, is named in `leftPaused` and left to recover() at the next start or
   * to an operator's resume. Without a scope (recover()), every such pause, as before. Once a newer cycle of this
   * process started, none is begun any more (its resumes outlived their bound).
   */
  async function resumeFrozen (record, { scope = null } = {}) {
    for (const p of await issues.listProjects()) {
      const project = p.id ?? p
      // The issues, and the run homes: a run of an earlier cycle this cycle froze is resumed the same way.
      const holders = [...await issues.listIssues(project).catch(() => []), ...(issues.listRunHomes ? await issues.listRunHomes(project).catch(() => []) : [])]
      for (const issue of holders) {
        const latest = issue.latestRun
        if (latest?.status !== 'paused') continue
        const run = await readRun(issue.path, latest.runId).catch(() => null)
        if (run?.pause?.kind !== 'full-verification') continue
        const named = { project, issueId: issue.id, runId: latest.runId }
        if (scope && !scope.includes(project)) { (record.leftPaused ??= []).push({ ...named, cycleId: run.pause.cycleId ?? null, reason: 'outside this cycle\'s scope' }); continue }
        if (run.pause.manualPending) { record.heldForOperator.push(named); continue }
        // A newer cycle started while this one was still resuming (its resumes outlived their bound): never resumed under it.
        if (controls.has(record) && current !== record) { (record.leftPaused ??= []).push({ ...named, cycleId: run.pause.cycleId ?? null, reason: 'a newer cycle started before this one finished resuming' }); continue }
        resumingNow.set(record, named)
        try {
          await supervisor.resume({ ...named, actor: 'service', origin: 'full-verification' })
          record.resumed.push(named)
        } catch (error) {
          record.refused.push({ ...named, reason: error.message })
        } finally {
          resumingNow.delete(record)
        }
      }
    }
  }

  return {
    /** Arm the delivery trigger. `fullVerification.at` starts nothing any more: said once when it is set. */
    start () {
      stopped = false
      if (readSettings()?.at) log.warn?.('[devpanel] the host settings name fullVerification.at: a cycle no longer starts at a daily time; it starts after afterDeliveries deliveries, by hand or by the top-level supervisor')
      armDeliveries()
    },
    stop () { stopped = true; cancelDeliveries?.(); cancelDeliveries = null },
    /**
     * What starts the Full verification playbook run when the delivery count is reached (full-verification-run.mjs
     * startEntrance), and whether such a run is being started or driven now (`busy`).
     */
    setEntrance (e) { entrance = e },
    /**
     * The only start of a cycle: a Full verification playbook run's (full-verification-run.mjs), the record naming the
     * run and its entrance (`trigger`: hand, deliveries, supervisor, playbook), interrupted as a stopped cycle when
     * `signal` aborts. `done` settles with the cycle's record once it ended.
     */
    async startForRun ({ by = 'operator', trigger = 'playbook', deliveries = null, run, signal = null }) {
      const cycle = await startCycle({ trigger, by, deliveries, run, signal })
      const record = current?.id === cycle.id ? current : null
      return { cycle, done: Promise.resolve(running).then(() => record ?? cycle) }
    },
    /**
     * A Full verification run an entrance started ended (full-verification-run.mjs): one the delivery check started that
     * the cycle refused makes its host wait for more deliveries (refusedAt), so a refusal never repeats each poll.
     */
    noteEntranceRunEnded ({ runId, refused = false }) {
      const started = entranceRuns.get(runId)
      entranceRuns.delete(runId)
      if (started && refused) refusedAt.set(started.host, started.count)
    },
    /** The projects a cycle started now would verify, from the same reading a start decides from (cycleInputs, cycleScope). */
    async scope () {
      const inputs = await cycleInputs()
      return { projects: cycleScope(inputs), unreadable: inputs.unreadable ?? [] }
    },
    /** One cycle's record by id: the one running now, else the record on disk; null when none has it. */
    async recordOf (cycleId) {
      if (running && current?.id === cycleId) return current
      return (await cycleRecords(verificationDir)).find((r) => r.id === cycleId) ?? null
    },
    /**
     * Deliver every end still owed to the top-level supervisor (a cycle recover() marked interrupted, or one whose
     * announcement failed), once each; called when the supervisor exists. Returns the cycle ids told.
     */
    async announcePending () {
      const told = []
      for (const record of (await cycleRecords(verificationDir)).reverse()) {
        if (record.announce === 'pending' && SETTLED_CYCLE.includes(record.state) && await announce(record)) told.push(record.id)
      }
      return told
    },
    /** A run ended: it may have delivered, so count the stages' deliveries again (coalesced). */
    noteRunEnded: () => deliveryCheck(),
    deliveryCheck,
    /**
     * A cycle the previous process left unfinished is marked interrupted; the runs it paused are
     * resumed, and what its instance drives left is destroyed and released (the sweep at the panel's
     * start removes an instance whose owner died as well).
     */
    async recover () {
      const record = await latestRecord()
      if (record && !SETTLED_CYCLE.includes(record.state)) {
        // Ended by recovery: owed to the top-level supervisor like any end, told once it exists (announcePending).
        Object.assign(record, { state: 'interrupted', endedAt: clock.iso(), error: 'the service stopped before the cycle ended; its runs were not resumed automatically', announce: 'pending' })
        // A framework entry waiting for its instances or being derived from them has no instance, workspace or run home.
        for (const entry of (record.projects ?? []).filter((e) => !e.driveId && ['deferred', 'deriving'].includes(e.state))) {
          Object.assign(entry, { state: 'interrupted', verdict: 'red', coverageEstablished: false })
        }
        for (const entry of (record.projects ?? []).filter((e) => e.driveId)) {
          if (entry.state !== 'settled' && entry.state !== 'refused') Object.assign(entry, { state: 'interrupted', verdict: entry.verdict ?? 'red', coverageEstablished: false })
          if (!entry.instance?.destroyed) {
            const destroyed = await Promise.resolve().then(() => destroyInstances(entry.driveId, { reason: 'cycle-interrupted', clock })).catch((error) => [{ name: entry.instance?.name, passed: false, error: error.message }])
            const mine = (destroyed ?? []).find((d) => d?.name === entry.instance?.name)
            entry.instance = { ...(entry.instance ?? {}), destroyed: mine ? { passed: mine.passed, at: clock.iso(), ...(mine.error ? { error: mine.error } : {}) } : { passed: true, at: clock.iso(), held: false } }
          }
          if (entry.workspace && !entry.workspace.released && !entry.workspace.retained) {
            const projectDir = await projectPathOf(entry.project).catch(() => null)
            await Promise.resolve().then(() => releaseWorkspace({ ...entry.workspace, projectPath: projectDir })).then(() => { entry.workspace.released = true }, (error) => { entry.workspace.retained = error.message })
          }
        }
        // A checkpoint the stop interrupted may have committed: what it committed is compared now, as after any attempt.
        for (const step of (record.outcome?.bump?.chain ?? []).filter((s) => s.status === 'running')) {
          Object.assign(step, { status: 'interrupted', reason: 'the service stopped while the action ran', versionAfter: await versionOf(step.project).catch(() => null), endedAt: clock.iso() })
          const dir = await Promise.resolve().then(() => projectPathOf(step.project)).catch(() => null)
          await afterCommit(record, step, dir ? await fs.realpath(dir).catch(() => dir) : null, { observedBy: 'recovery' })
          record.outcome.committed = false
        }
        await write(record)
      }
      const resumed = { id: record?.id ?? null, resumed: [], heldForOperator: [], refused: [] }
      await resumeFrozen(resumed)
      return resumed
    },
    async latest () {
      const cycle = running ? current : await latestRecord({ strict: true })
      return {
        // Deliveries per stage after which the engine starts a cycle itself; 0: never (people and the supervisor decide).
        afterDeliveries: afterDeliveries(),
        active: Boolean(running),
        frozen: supervisor.frozen?.() ?? null,
        deliveries: lastDeliveryCheck,
        cycle,
        // What changed since the last verification, per repository: issues delivered, commits by hand, uncommitted (changeList).
        changes: changeList(cycle)
      }
    },
    /** For tests: the cycle in progress settles. */
    settle: () => Promise.resolve(running)
  }
}
