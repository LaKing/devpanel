import crypto from 'node:crypto'

/*
 * A modules tier on a dynamic stage instance (docs/project-infrastructure.md
 * "A stage instance per run"): `testDrive.modules.instance` declares how the
 * stage host creates, starts and destroys an instance, and the tier's commands
 * name it with `{{instance}}` (its root) and `{{instanceName}}`. This file is
 * the part that reads no host: the name, the substitution, which commands a
 * drive runs, and what a finished drive says about the instance. The slots and
 * the destroy are stage-instances.mjs.
 *
 * Without `instance` the tier is the base-instance mode: its commands name one
 * fixed instance, and a drive holds the staging host whole (drive-slots.mjs).
 */

// What the stage's own tooling accepts as a name; the engine never sends another.
export const INSTANCE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
export const CREATE_ID = 'instance-create'
export const START_ID = 'instance-start'
export const SYNC_ID = 'instance-sync-deps'
export const DESTROY_ID = 'instance-destroy'

/**
 * Whether a failed command ended by its own exit: no timeout, no signal, no
 * report that the drive cannot be made, and an exit status a program chooses
 * (1–123). 124 is the remote timeout, 125–127 a command that could not be
 * launched, 128+n a shell's word for a signal, 255 ssh's own. Only a chosen
 * exit is a test's answer; anything else leaves the instance's state in doubt.
 */
export const exitedOnItsOwn = (c) => !c.timedOut && !c.signal && !c.unavailable && Number.isInteger(c.exitCode) && c.exitCode >= 1 && c.exitCode < 124

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')

// A busy response is safe to retry on the primary only before a test was
// dispatched and when the rejected instance is accounted for.
export function confirmedRemoval (receipt, expected, host, runId) {
  return Boolean(host && runId && receipt?.passed === true && receipt.runId === runId &&
    receipt.name === expected.name && receipt.root === expected.root && receipt.host === host)
}

export function spareRefusal (branch, expected, { id, host, runId }) {
  if (!branch || branch.commands?.some(c => c.id === id)) return null
  const instance = branch.stageInstance
  if (!instance) return branch.instancePoolFull === true ? 'instances-full' : null
  const steps = branch.commands?.filter(c => c.id === expected.start.id)
  const start = steps?.[0]
  if (steps?.length !== 1 || start.passed !== false || start.timedOut || start.signal ||
      !expected.start.busyExitCodes?.includes(start.exitCode) || instance.state !== 'destroyed' ||
      instance.name !== expected.name || instance.root !== expected.root || instance.host !== host || instance.fresh !== true ||
      !confirmedRemoval(instance.destroyed, expected, host, runId)) return null
  return 'stage-full'
}

/**
 * The instance of a run: its id, lower-cased, when that is a valid name (so the
 * stage's own listing shows which run an instance belongs to), else a hash of
 * it. `scope` names another tree of the same run (a hook subscriber's project),
 * which needs an instance of its own. The same input always gives the same name:
 * a run finds, and removes, what an earlier process of it left.
 */
export function instanceName (runId, scope = null) {
  const plain = `dp-${String(runId).toLowerCase()}`
  if (!scope && INSTANCE_NAME.test(plain)) return plain
  return `dp-${scope ? 's' : 'r'}-${sha(scope ? `${runId}\0${scope}` : String(runId)).slice(0, 24)}`
}

/**
 * The instance of a full verification cycle's drive for one project (full-verification.mjs): `dp-fv-<yyyymmdd>-<n>-<h>`,
 * the cycle id's date and ordinal and the first 8 hex of sha256(project id), e.g. `dp-fv-20261201-1-8472569e` for
 * shop.example-project in cycle 2026-12-01.1. It depends on the cycle id and the project id only. Shorter than a run's
 * `dp-<run id>` (36 after `dp-`): the framework refuses a Unix socket path over 107 bytes, and its longest one under
 * `<instance root>/<name>/runtime/processes/` is exactly 107 with 36. An ordinal of more than 9 digits (30 characters
 * after `dp-`, never reached) throws.
 */
export function cycleInstanceName (cycleId, project) {
  const [, day, ordinal] = /^(\d{4}-\d{2}-\d{2})\.(\d+)$/.exec(String(cycleId)) ?? []
  if (!day || ordinal.length > 9) throw new Error(`no stage instance name for cycle ${cycleId}: a cycle id is <yyyy-mm-dd>.<ordinal of at most 9 digits>, so the name stays within 30 characters after dp- (at most 32)`)
  return `dp-fv-${day.replaceAll('-', '')}-${ordinal}-${sha(String(project)).slice(0, 8)}`
}

const PLACEHOLDER = /\{\{instance(Name)?\}\}/
// The revision's changed dependency manifests in a syncDependencies command: a word of its own.
export const CHANGED = '{{changed}}'
export const takesChanged = (run) => typeof run === 'string' && run.split(CHANGED).length === 2 && /(^|\s)\{\{changed\}\}(\s|$)/.test(run)

/** Whether a command text names the instance. */
export const namesInstance = (run) => typeof run === 'string' && PLACEHOLDER.test(run)

/** A command with `{{instance}}` and `{{instanceName}}` filled for the instance `{ name, root }`. */
export const fill = (command, { name, root }) => ({ ...command, run: command.run.replaceAll('{{instanceName}}', name).replaceAll('{{instance}}', root) })

/**
 * A drive's target bound to its instance: every command names it, and
 * `stageInstance` carries what the check runner needs to create it on the
 * first drive and to remove it. The commands stay the reuse form (load,
 * restart); `driveCommands` gives the first drive's.
 */
export function withInstance (target, modules, name) {
  if (!INSTANCE_NAME.test(name ?? '')) throw new Error(`a modules tier with a stage instance needs a valid instance name, got ${JSON.stringify(name)}`)
  const declared = modules.instance
  const at = { name, root: `${declared.root.replace(/\/+$/, '')}/${name}` }
  return {
    ...target,
    commands: target.commands.map((c) => fill(c, at)),
    ...(target.finallyCommands ? { finallyCommands: target.finallyCommands.map((c) => fill(c, at)) } : {}),
    stageInstance: {
      ...at,
      ...(Number.isInteger(declared.max) ? { max: declared.max } : {}),
      ...(declared.baseIdentity ? { baseIdentity: declared.baseIdentity } : {}),
      create: { ...fill(declared.create, at), id: CREATE_ID },
      start: { ...fill(declared.start, at), id: START_ID },
      destroy: fill(declared.destroy, at),
      // dependency-sync.mjs: the template keeps `{{changed}}` until a drive knows the revision's manifests.
      ...(declared.syncDependencies ? { syncDependencies: (({ revert, ...sync }) => ({ ...fill(sync, at), id: SYNC_ID, revert: fill(revert, at) }))(declared.syncDependencies) } : {}),
      ids: { lint: modules.lint.id, load: modules.load.id, restart: modules.restart.id, ready: modules.ready.id }
    }
  }
}

/**
 * The commands of one drive. On an instance that runs already they are the
 * tier's own: lint, load, restart, ready, tests. A first drive creates the
 * instance from the candidate instead of loading into one, so create comes
 * first (lint reads the instance's toolchain), start takes restart's place and
 * load is left out.
 */
export function driveCommands (target, fresh) {
  const instance = target.stageInstance
  if (!instance || !fresh) return target.commands
  const { load, restart } = instance.ids
  return [instance.create, ...target.commands.filter((c) => c.id !== load).map((c) => c.id === restart ? instance.start : c)]
}

/**
 * What a finished drive leaves of its instance:
 *   live       the commands that bring it up all passed: the next drive loads into it
 *   untouched  none of them ran (the candidate never arrived): as it was before the drive
 *   doubt      one failed, was cut short or was skipped: what runs there is unknown, so it
 *              is destroyed and the next drive, a retry included, creates a fresh one
 */
export function instanceVerdict (target, fresh, result) {
  const { ids } = target.stageInstance
  const steps = fresh ? [CREATE_ID, START_ID, ids.ready] : [ids.load, ids.restart, ids.ready]
  const records = steps.map((id) => (result.commands ?? []).find((c) => c.id === id))
  if (!records[0]) return 'untouched'
  return records.every((c) => c?.passed) ? 'live' : 'doubt'
}

/** How long each lifecycle step of a drive took, from its command records. */
export function instanceTimings (target, fresh, result) {
  const { ids } = target.stageInstance
  const of = (id) => (result.commands ?? []).find((c) => c.id === id)
  const ms = (id) => of(id)?.durationMs ?? null
  const startWait = of(START_ID)?.busyWaitMs
  return fresh
    ? { created: of(CREATE_ID)?.passed === true, createMs: ms(CREATE_ID), startMs: ms(START_ID), ...(startWait ? { startWaitMs: startWait } : {}), readyMs: ms(ids.ready) }
    : { loadMs: ms(ids.load), restartMs: ms(ids.restart), readyMs: ms(ids.ready) }
}

const seconds = (ms) => ms == null ? 'not run' : `${Math.round(ms / 1000)} s`

/**
 * A check's stage instance in a sentence, for reviewers and the run explanation:
 * which instance, whether this drive created it, what that cost and what became of
 * it. Empty for a drive in base-instance mode.
 */
export function instanceWords (check) {
  const used = check?.stageInstance
  if (!used) return ''
  const waited = (used.slotWaitMs ?? 0) + (used.startWaitMs ?? 0)
  const sync = used.dependencySync
  const reverted = sync?.reverted ? (sync.reverted.passed ? ` As the drive ended they were reverted, so the stage is back on its deployed dependencies (${seconds(sync.reverted.durationMs)}).` : ` As the drive ended their revert failed (${sync.reverted.error}): the stage still runs them, the record on the host says so, and the run's end tries again.`) : ''
  const synced = !sync ? ''
    : sync.outcome === 'synced' ? ` Before that the revision's changed dependency manifests (${sync.files.join(', ')}) were installed on the whole stage of ${used.host} (${seconds(sync.durationMs)}).${reverted}`
      : sync.outcome === 'not-changed' ? ` ${sync.reason}`
        : sync.outcome === 'earlier' ? ` The dependencies an earlier drive of the run installed (${sync.files.join(', ')}) were still on the stage.${reverted}`
          : ` Installing the revision's changed dependency manifests (${sync.files.join(', ')}) on the stage of ${used.host} ${sync.outcome === 'unavailable' ? 'was refused' : 'failed'} (${seconds(sync.durationMs)}): ${sync.reason}${reverted}`
  const runs = (list) => list.map((d) => `run ${d.runId ?? 'unknown'} (${d.owner})`).join(', ')
  const foreign = !used.foreignSync ? '' : used.foreignSync.timedOut ? ` Create was refused while another run's dependencies stood on the stage (${runs(used.foreignSync.by)}), longer than a drive waits.`
    : ` Create was refused while another run's dependencies stood on the stage (${runs(used.foreignSync.by)})${used.foreignSync.waitedMs ? `; the drive waited ${seconds(used.foreignSync.waitedMs)} for their revert and asked again` : ''}.`
  const disturbed = used.disturbedBy?.length ? ` During this drive another run's dependency ${used.disturbedBy.map((d) => `${d.event} (${runs([d])})`).join(', ')} stopped every instance on ${used.host}.` : ''
  const stale = used.recreated ? ` The instance had gone stale between its creation and its start (${used.recreated.said}), so it was destroyed and created again in this drive.` : ''
  const how = used.state === 'not-created' ? `The drive ended before stage instance ${used.name} was created on ${used.host}.`
    : used.fresh && used.created === false ? `Stage instance ${used.name} could not be created on ${used.host} from this candidate (create ${seconds(used.createMs)}); nothing was started or tested.`
    : used.fresh ? `This drive created stage instance ${used.name} on ${used.host} for the run (create ${seconds(used.createMs)}, start ${seconds(used.startMs)}, ready ${seconds(used.readyMs)}${waited ? `, after waiting ${seconds(waited)} for room on the host` : ''}).`
      : `This drive loaded the candidate into the run's stage instance ${used.name} on ${used.host} (load ${seconds(used.loadMs)}, restart ${seconds(used.restartMs)}, ready ${seconds(used.readyMs)}).`
  const why = used.destroyed?.reason === 'dependencies-reverted' ? 'ran on the dependencies this drive installed' : used.fresh ? 'did not come up' : 'did not come back after the load'
  const gone = !used.destroyed || used.created === false ? ''
    : ` The instance ${why}, so it was ${used.destroyed.passed ? 'destroyed' : `to be destroyed, which failed (${used.destroyed.error}); it keeps its slot until that succeeds`}: the next drive creates a new one.`
  const replaced = !used.replaced ? ''
    : used.replaced.reason === 'stage-dependencies-replaced' ? ` The run's earlier instance was destroyed first: another run's dependency ${used.replaced.by.map((d) => `${d.event} (${runs([d])})`).join(', ')} stopped it since its last drive.`
      : ` The run's earlier instance was destroyed first: this revision's dependency manifests are not the ones it was created with.`
  return replaced + how + stale + foreign + synced + disturbed + gone
}
