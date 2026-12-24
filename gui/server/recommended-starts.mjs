import { allowsAuditorFallback, alternateAuditor } from './runtime/model-fallback.mjs'
import * as store from './runtime/store.mjs'
import { readAutoStart, readRefusal } from './auto-start.mjs'
import { settled } from './issue-family.mjs'
import { standingStarts, startId } from './ready-queue.mjs'
import { usesHeadTrees } from './runtime/head-trees.mjs'
import { locksModules } from './runtime/module-locks.mjs'

/*
 * What a finished triage recommends, and what start() would refuse that playbook for now.
 *
 * The ready queue chooses no playbook, so it could not say that a full verification's freeze or a seat's model on
 * hold is in the way of one. A triage's recommendation is a playbook, the one its automatic start uses with no run
 * options, so for it both can be read, by the tests start() itself applies. A start_run that was refused for something
 * temporary names its playbook and options too, and is read as that. Read-only, an observation like the rest of the
 * queue: start() decides. What cannot be read is said (`unavailable`), never taken for nothing in the way.
 */

/** The ids of the playbooks that write code: those whose strategy records revisions, as module locks tell them. */
export const codingPlaybooks = (config) => new Set([...(config?.playbooks?.values() ?? [])].filter((p) => locksModules(config.strategies.get(p.strategy))).map((p) => p.id))

/**
 * Whether a run record is of a coding playbook: as the run was configured (`playbook.writesCode`, store.initRun), since
 * the catalogue may have lost or changed its playbook. A record from before that was kept is told by its revisions, its
 * module locks and today's catalogue.
 */
export const isCodingRun = (run, coding) => run?.playbook?.writesCode ?? Boolean(run?.revisions?.length || run?.moduleLocks || coding.has(run?.playbook?.id))

/** The same for a record from before that was kept, off the snapshot beside it: null when it cannot be read, or the issue is packed. */
export async function frozenWritesCode (issuePath, runId) {
  const snapshot = issuePath ? await store.readSnapshot(issuePath, runId).catch(() => null) : null
  return snapshot?.phases ? locksModules(snapshot) : null
}

/**
 * @param resolve      (playbook, project, config, runOptions) => resolved playbook or null; an automatic start has no run options
 * @param freezeHolds  (project, resolved) => {cycleId} | null, the run supervisor's
 * @param holderFor    (project, resolved, rows) => {issueId, runId} | null: a live run this playbook in particular cannot run beside
 * @param availability the host-wide record of exhausted models
 * @param operatorRequest (project, issue) => {at, playbook, runOptions} | null: the coding start a person last asked for (handoffs.mjs)
 */
export function createRecommendedStarts ({ resolve, freezeHolds = async () => null, holderFor = async () => null, operatorRequest = async () => null, availability }) {
  // Both are written once per triage run and never change, so a reading every few seconds opens neither twice.
  const options = new Map(), outcomes = new Map()

  async function autoStartOf (issue, runId) {
    if (!options.has(runId)) {
      const snapshot = await store.readSnapshot(issue.path, runId).catch(() => null)
      if (!snapshot) return { autoStart: null, autoStartUnread: true, refusal: null }
      options.set(runId, snapshot.runOptions?.autoStart ?? null)
    }
    const autoStart = options.get(runId)
    if (autoStart === true && !outcomes.has(runId)) {
      const record = await readAutoStart(issue.path, runId)
      if (record) outcomes.set(runId, readRefusal(record))
    }
    return { autoStart, refusal: outcomes.get(runId) ?? null }
  }

  const wrote = new Map()
  async function ranCoding (issue, latest, coding) {
    if (latest.writesCode != null) return latest.writesCode
    if (!wrote.has(latest.runId)) wrote.set(latest.runId, await frozenWritesCode(issue.path, latest.runId))
    return wrote.get(latest.runId) ?? coding.has(latest.playbook)
  }

  async function startFacts (project, rows, playbook, config, runOptions, locksUnread) {
    const missing = []
    const read = (what, promise) => promise.catch((error) => { missing.push(`${what}: ${error.message}`); return null })
    const resolved = await read('the playbook', Promise.resolve(resolve(playbook, project, config, runOptions)))
    const out = { coding: codingPlaybooks(config).has(playbook), maxCostUsd: null, gate: null, held: [], holder: null }
    if (!resolved) return { ...out, unavailable: missing[0] ?? `the playbook ${playbook} does not resolve` }
    if (config?.projects?.get(project)?.workspace?.codingHeadTrees?.length) out.usesHeadTrees = usesHeadTrees(resolved.workspace)
    const occupied = Object.values(resolved.participants ?? {}).map(s => s.model.id)
    for (const [role, seat] of Object.entries(resolved.participants ?? {})) {
      const cooling = await read(`whether ${seat.model.id} is on hold`, availability.check(seat.model.id))
      if (cooling && allowsAuditorFallback(resolved, role)) {
        const choice = await read('eligible replacement auditors', alternateAuditor({
          snapshot: resolved, role, occupied, loadModels: () => [...(config?.roster?.values() ?? [])], availability
        }))
        if (choice) {
          occupied.push(choice)
          continue
        }
      }
      if (cooling) out.held.push({ model: seat.model.id, role, until: cooling.exhaustedUntil ?? null, assumed: Boolean(cooling.assumed) })
    }
    if (out.coding && locksUnread) missing.push(`its module locks: ${locksUnread}`)
    out.maxCostUsd = resolved.budgets?.maxCostUsd ?? null
    out.gate = await read('the full verification\'s freeze', freezeHolds(project, resolved))
    out.holder = await read('who holds the checkout', holderFor(project, resolved, rows))
    return missing.length ? { ...out, unavailable: missing.join('; ') } : out
  }

  /**
   * One project's facts, {project/id: fact} each: `recommended`, of the sized issues still waiting for their first coding
   * run since the triage, with what a person asked for since (`operator`, with `facts` of its own), and `requested`, of each
   * refused start in `refused` as it was asked for ({startId: fact}). `locksUnread` is why the project's module locks
   * could not be read: locks nobody could read are no free modules. A configuration is resolved once a reading.
   */
  return async function read (project, rows, { config, refused = {}, locksUnread = null } = {}) {
    const recommended = {}, requested = {}, coding = codingPlaybooks(config), known = new Map()
    const factsOf = async (playbook, runOptions = {}) => {
      const key = startId(playbook, runOptions)
      if (!known.has(key)) known.set(key, await startFacts(project, rows, playbook, config, runOptions, locksUnread))
      return known.get(key)
    }
    for (const issue of rows) {
      const { sizing, latestRun: latest } = issue, key = `${project}/${issue.id}`
      if (refused[key] && !settled(issue)) for (const { playbook, runOptions } of standingStarts(refused[key], latest)) if (playbook) (requested[key] ??= {})[startId(playbook, runOptions)] = await factsOf(playbook, runOptions)
      if (!sizing?.recommendedPlaybook || !sizing.runId || !latest || issue.kind === 'inquiry' || settled(issue)) continue
      const own = latest.runId === sizing.runId
      const waiting = own ? latest.status === 'completed' || Boolean(latest.ownerInput && !latest.live) : latest.runId > sizing.runId && !await ranCoding(issue, latest, coding)
      if (!waiting) continue
      const playbook = sizing.recommendedPlaybook, asked = await operatorRequest(project, issue)
      const operator = asked && !(asked.at < sizing.at) ? { ...asked, facts: await factsOf(asked.playbook, asked.runOptions) } : null
      recommended[key] = { waiting, triageRunId: sizing.runId, triagedAt: sizing.at ?? null, playbook, verdict: sizing.autonomy?.verdict ?? null, ...await autoStartOf(issue, sizing.runId), ...await factsOf(playbook), ...(operator ? { operator } : {}) }
    }
    return { recommended, requested }
  }
}
