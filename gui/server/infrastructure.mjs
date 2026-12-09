import { MODULE_SLOTS } from './infrastructure/modules-errors.mjs'
export { confinedCommandErrors } from './infrastructure/confined.mjs'
export { MODULE_SLOTS, modulesErrors } from './infrastructure/modules-errors.mjs'
export { infrastructureErrors, tierErrors, localChecksErrors } from './infrastructure/errors.mjs'

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

export function stagingTarget (infra) {
  return { kind: 'ssh', materialize: 'archive', ssh: infra.staging.ssh,
    commands: infra.testDrive.commands, ...(infra.testDrive.finallyCommands ? { finallyCommands: infra.testDrive.finallyCommands } : {}),
    ...(infra.testDrive.confinement ? { confinement: infra.testDrive.confinement } : {}),
    ...(infra.testDrive.compareBaseline ? { compareBaseline: true } : {}),
    // A test drive costs ~20 minutes, so by default only an approved revision
    // pays for one; `retryFailed` absent means the engine's default of one retry.
    timing: infra.testDrive.timing ?? 'approved',
    ...(Number.isInteger(infra.testDrive.retryFailed) ? { retryFailed: infra.testDrive.retryFailed } : {}),
    // Only when off: an unset project keeps its target hash, so its baselines stay valid.
    ...(infra.testDrive.classifyUnstable === false ? { classifyUnstable: false } : {}),
    // Smoke beside the reviews, the full drive after approval (tierErrors
    // refuses every-revision timing with tiers).
    ...(infra.testDrive.tiers ? { tiers: infra.testDrive.tiers } : {}),
    // The staging files are named in the project; the target carries paths.
    ...(infra.testDrive.baselineCache ? { baselineCache: (({ stagingFiles = [], ...rest }) => ({ ...rest, files: stagingFiles.map((n) => infra.staging.files?.[n]).filter(Boolean) }))(infra.testDrive.baselineCache) } : {}),
    // The command-level fence (0e) is only as strong as its probe; the target
    // names the project root so the probe can prove it invisible.
    ...(infra.staging.projectRoot ? { projectRoot: infra.staging.projectRoot } : {}) }
}

/**
 * The check target of every playbook that records revisions on a Boilerplate
 * project (every project with `infrastructure`): the modules tier, beside the
 * reviews (or after approval with `modules.timing: approved`), never the smoke/full drive (those stay on the project for the full
 * verification). Without `testDrive.modules` the target has no `modules` and
 * the engine records each revision's check as unavailable, naming why.
 */
export function modulesTarget (infra) {
  const modules = infra.testDrive.modules
  // Beside the reviews unless the tier declares `timing: approved` (modules-tier.mjs modulesTiming).
  return { kind: 'ssh', materialize: 'archive', ssh: infra.staging.ssh, tier: 'modules', timing: modules?.timing ?? 'every-revision',
    commands: modules ? MODULE_SLOTS.filter((slot) => modules[slot]).map((slot) => modules[slot]) : [],
    ...(modules ? { modules } : {}),
    ...(modules?.finallyCommands ? { finallyCommands: modules.finallyCommands } : {}),
    ...(infra.testDrive.confinement ? { confinement: infra.testDrive.confinement } : {}),
    ...(Number.isInteger(infra.testDrive.retryFailed) ? { retryFailed: infra.testDrive.retryFailed } : {}),
    ...(infra.staging.projectRoot ? { projectRoot: infra.staging.projectRoot } : {}) }
}

/** The `kind: local` check target of a project's own checks. */
export function localTarget (checks) {
  return { kind: 'local', commands: checks.commands,
    ...(checks.finallyCommands ? { finallyCommands: checks.finallyCommands } : {}),
    ...(checks.confinement ? { confinement: checks.confinement } : {}),
    ...(checks.compareBaseline ? { compareBaseline: true } : {}),
    // Absent timing is the engine's every-revision: a local check is cheap.
    ...(checks.timing ? { timing: checks.timing } : {}),
    ...(Number.isInteger(checks.retryFailed) ? { retryFailed: checks.retryFailed } : {}),
    ...(checks.classifyUnstable === false ? { classifyUnstable: false } : {}),
    ...(checks.tiers ? { tiers: checks.tiers } : {}) }
}

export function infrastructureBrief (infra, { testDriveFile = null } = {}) {
  if (!infra) return 'No project infrastructure is configured. Do not invent container names, access methods or test results.'
  const view = testDriveFile ? { ...infra, testDrive: {
    ...JSON.parse(JSON.stringify(infra.testDrive, (key, value) => key === 'run' && typeof value === 'string' ? '(see full recipe)' : value)),
    fullRecipe: testDriveFile
  } } : infra
  return `Project infrastructure (operator configuration):
${JSON.stringify(view, null, 2)}
Orient yourself using the configured documentation and source ownership before editing. Work on the candidate in your isolated worktree; do not substitute the live checkout or deployment code for the candidate.
Staging is the test-drive environment. Deployment containers are inspection-only during authoring: do not deploy, restart, install into, or mutate them. Never copy instance secrets, runtime state or business data between environments.
SSH hostRef uses ssh-config:<destination> or a named env:/file: reference resolved by devpanel. Credentials stay on the host; never print them. Environment files are named diagnostic resources, not source for the patch.
The engine uploads and verifies the exact candidate in a fresh directory under staging.ssh.workdir and runs the testDrive commands there according to the resolved check schedule. finallyCommands collect logs and stop the test instance even on failure. Commands must run the uploaded candidate, keep it unchanged, and clean up their own processes. A command with kind: candidate runs as the unit user inside an allow-list (the candidate directory, read-only /usr, /etc and /sys, an empty home with only testDrive.confinement paths) in its own transient unit — no host secrets, other projects or the shared instance are visible, and it has no network unless it declares network: true; service: true starts the application and the engine stops it after the finalizers (with startedMarker, the start command passes only once the unit is active and that file exists, within startedTimeoutSeconds, default 120); join: <service> enters that running service's own fenced view and private network (readiness, selftests). kind: privileged (unit management, the journal) sees the host but not the candidate. A check result records its confinement level. Do not run the live-checkout deployment script as a candidate test.
Inspect recorded checks and command logs before making verification claims. Do not assume the project cannot run locally means it cannot be tested: use staging. Report access failures as unavailable, not passed. Remote inspection is allowed via the configured access; automated candidate staging mutation belongs to the configured test drive. If stagingDeployment.enabled is true, explicitly requested shared-stage deployment is a separate supervisor deploy_staging operation, outside authoring playbooks. Analysis cannot deploy. The staging and deployment playbooks perform installed infrastructure.release target commands with verified checkpoints and recovery; production promotes an exact successful staging release. Participants inspect the receipts; only the engine runs release mutations. The legacy shared-stage operation remains available for its explicitly requested scope. Do not reinterpret a shared deployment request as an isolated candidate test. Local tooling restrictions still apply.
Committing the live checkout is an operator/supervisor project action (checkpoint.sh), never something a participant runs from a worktree: author in the worktree and let delivery and integration carry the candidate.${brokerBrief(infra)}`
}

/** When an environment declares a database, seats read it through the broker (Phase 3). */
function brokerBrief (infra) {
  const envs = [infra.staging, ...(infra.deployments ?? [])].filter((e) => e?.database)
  if (!envs.length) return ''
  return `
Broker (devpanel MCP server): ${envs.map((e) => e.id).join(', ')} declare a database. Read environment state with the tools inspect_environment {environment, resource} and db_query {environment, query: {op, database, collection, filter, projection, sort, limit, skip, field, pipeline}} — never over SSH, and never by reading database files. db_query is read-only and allow-listed (find, count, distinct, aggregate, listCollections; no $where/$function/$out/$merge); results are capped and truncation is marked. Staging is granted to the project; a production environment answers only under an operator's grant on this issue. Every call is recorded as run evidence, and its results belong to the whole run.`
}

/** `config`: a configuration already loaded (or being loaded), for a reader asking about many projects. */
export async function projectInfrastructure (project, { root, config: loaded = null } = {}) {
  const { loadConfig } = await import('./config/load.mjs')
  const config = await (loaded ?? loadConfig({ root }))
  const errors = config.errors.filter(e => e.file?.endsWith(`/projects/${project}.yaml`))
  if (errors.length) throw new Error(errors.map(e => e.message).join('; '))
  return config.projects.get(project)?.infrastructure ?? null
}

/** Bounded diagnostics: callers choose an operator-declared resource, never shell text. */
export async function inspectEnvironment ({ project, environment, resource = 'status' }, { root, signal } = {}) {
  const infra = await projectInfrastructure(project, { root })
  const env = infra && [infra.staging, ...infra.deployments].find(e => e.id === environment)
  if (!env) throw Object.assign(new Error('Unknown configured environment'), { status: 400 })
  const file = Object.hasOwn(env.files, resource) ? env.files[resource] : null
  const command = resource === 'status' ? env.statusCommand : file ? `tail -c 32768 -- ${quote(file)}` : null
  if (!command) throw Object.assign(new Error('Unknown configured diagnostic resource'), { status: 400 })
  // Imported here: reading a project's infrastructure, as npm run overview does, loads nothing that spawns.
  const [{ sshConnection }, { runProcess }] = await Promise.all([import('./runtime/ssh.mjs'), import('./runtime/process.mjs')])
  const ssh = await sshConnection(env.ssh)
  const timeout = AbortSignal.timeout(20000)
  const result = await runProcess({ ...ssh, args: [...ssh.args, command], signal: signal ? AbortSignal.any([signal, timeout]) : timeout, maxBuffer: 65536 })
  return { project, environment, resource, at: new Date().toISOString(), exitCode: result.code,
    available: result.code === 0 && !result.cancelled, stdout: result.stdout.slice(-32768), stderr: result.stderr.slice(-4096) }
}
