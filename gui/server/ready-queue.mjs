import { canonicalOptions } from './config/run-options.mjs'
import { splitByCampaign } from './decisions/wake-filter.mjs'
import { openDependencies } from './issue-dependencies.mjs'
import { settled } from './issue-family.mjs'
import { ASSESS_PLAYBOOKS } from './reporters.mjs'
import { admits } from './runtime/spending-policy.mjs'
import { conflictMessage, headTreeConflict } from './runtime/head-trees.mjs'
import { capacityOffers } from './queue-capacity.mjs'
import { concurrentStarts } from './supervisor-starts.mjs'

/*
 * What the top-level supervisor could start next, read for it by the engine.
 *
 * Without this it assembled the answer from separate reads, or found out by trying: a held checkout, an open
 * prerequisite and a full concurrency limit were each learned from a refused start. The queue reads the same
 * facts admission reads, so it says what admission would say, and it is an observation: start_run re-checks
 * everything, and a start that loses a race is still refused.
 *
 * Membership is the declared campaign (`splitByCampaign`, so one definition of "outside"); no campaign means
 * the whole panel, ordered by focus. It narrows this reading only: overview, list_issues and start_run still
 * reach every issue, and `outside` counts what was left out.
 *
 * Every block says what ends it, and `until.at` is a time only when one is known. It is known only for a
 * spending window. A run's wall-clock budget is a limit and pauses suspend it, so it is not when a run ends.
 * A model's availability has its own time, but belongs to a model, and where no playbook is chosen yet only
 * seatModels says it.
 *
 * A finished triage has chosen one, and so has a start_run that was refused: for that very playbook the queue also
 * reads what start() and its admission refuse it for (recommended-starts.mjs): a full verification's freeze, a seat's
 * model on hold, a module, a report's trust. What could not be read blocks too (`start-unverified`). When the start
 * was refused for something temporary, the issue is offered again once nothing is in the way. The refusal itself
 * stands and nothing is retried: the supervisor previews and starts it, or does not.
 *
 * One issue can have several such starts, told apart by playbook and run options (`startId`). Each keeps its own blocks
 * through the offer, the wake (`starts` in the observation) and the handoff record (`attribution`): one that is held
 * says nothing of another that is free.
 */

const PRIORITY_ORDER = { urgent: 0, high: 1, normal: 2, low: 3 }
const DISPLAY_ROWS = 30
// Which rows the display cap keeps first; shown in queue order all the same.
const STATE_RANK = { running: 0, ready: 1, blocked: 2, decide: 3 }
// What each block's end is told as. Not `start-limit`, nor the panel's `finishing` and `session-starts`: only Start and
// New session end those, and the first prompt after either carries the whole queue.
const FREED_AS = {
  'checkout-held': 'checkout-released', 'head-tree': 'head-tree-released', dependency: 'dependency-settled', 'module-lock': 'module-lock-released', 'verification-gate': 'verification-ended', 'model-held': 'model-available',
  'spending-window': 'spending-window-rolled', 'start-unverified': 'start-verified', 'report-trust': 'trust-raised', 'owner-input': 'owner-answered', 'unreadable-run': 'run-record-settled',
  'launch-unresolved': 'launch-reconciled', 'failed-launch': 'launch-retry-authorized', 'own-run': 'run-ended'
}
const CAPACITY_PANEL = ['concurrency', 'spending-window']
// Limits of the supervisor's own starts: no word on an issue outside its campaign, which a person starts.
const SUPERVISOR_ONLY = ['launch-unresolved', 'failed-launch', 'start-limit', 'spending-window']
// What a person's own start is not refused for.
const NOT_FOR_A_PERSON = [...SUPERVISOR_ONLY, 'dependency', 'report-trust', 'owner-input']
const TRUST_ENDS = 'an operator starts it from the panel, or lets its reporter start more'
// How many other starts of an issue a row names; every one is still judged, offered and told.
const DISPLAY_STARTS = 3

const until = (event, at = null) => ({ event, at })
const keyOf = (project, id) => `${project}/${id}`

/** An issue's age is when it was opened: ages to compare, oldest first; an issue with no date sorts last. */
export const openedAt = (issue) => {
  const at = Date.parse(issue.openedAt ?? issue.openedOn ?? '')
  return Number.isFinite(at) ? at : Infinity
}

function nextWindowStart (limit, now) {
  const d = new Date(now)
  return new Date(limit.startsWith('monthly') ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString()
}

/** What stops every start, whichever issue it is for. */
function panelBlocks ({ state, spending, usage, now }) {
  const out = []
  const used = concurrentStarts(state), limits = state.limits ?? {}
  if (state.finishing) out.push({ kind: 'finishing', until: until('a new activation') })
  if (limits.maxRuns != null && (state.starts ?? 0) >= limits.maxRuns) out.push({ kind: 'session-starts', used: state.starts, limit: limits.maxRuns, until: until('an operator raises maxRuns on Start or begins a New session') })
  if (limits.maxConcurrent != null && used >= limits.maxConcurrent) out.push({ kind: 'concurrency', used, limit: limits.maxConcurrent, until: until('a live run settles') })
  if (spending?.active && usage) {
    // The smallest priced start: what stops any start, and not what only an unpriced one would be refused for.
    const verdict = admits({ policy: spending.policy, usage, subject: 'run-start', maxCostUsd: 0.000001, concurrent: used })
    if (!verdict.ok) {
      if (verdict.limit === 'concurrent') {
        if (!out.some((b) => b.kind === 'concurrency')) out.push({ kind: 'concurrency', used, limit: spending.policy.concurrent, until: until('a live run settles') })
      } else out.push({ kind: 'spending-window', limit: verdict.limit, until: until(verdict.until, nextWindowStart(verdict.limit, now)) })
    }
  }
  return out
}

/** Which start it is: another playbook, or other options (participants above all), is another start. */
export const startId = (playbook, runOptions) => JSON.stringify([playbook ?? null, canonicalOptions(runOptions ?? {})])

/**
 * A refused start that still says this issue is wanted, as {at, playbook?, runOptions?, maxCostUsd?, earlier?}, or null: a
 * later run of it answers it. `earlier` holds the other starts of the issue refused before this one. An older state file
 * kept the time only: it does not say which start that was.
 */
export function standing (refused, latest) {
  const start = typeof refused === 'string' ? { at: refused } : refused ?? null
  const answered = (s) => Date.parse(latest?.startedAt ?? '') > Date.parse(s.at)
  if (!start || answered(start)) return null
  const { earlier = [], ...own } = start, kept = earlier.filter((s) => !answered(s))
  return { ...own, ...(kept.length ? { earlier: kept } : {}) }
}

/** The same as a list, the one asked for last first. */
export function standingStarts (refused, latest) {
  const start = standing(refused, latest)
  if (!start) return []
  const { earlier = [], ...own } = start
  return [own, ...earlier]
}

/** `previous` with a start refused now: each start once, and none dropped for their number. */
export function rememberStart (previous, start) {
  const earlier = standingStarts(previous, null).filter((s) => startId(s.playbook, s.runOptions) !== startId(start.playbook, start.runOptions))
  return { ...start, ...(earlier.length ? { earlier } : {}) }
}

/** The refused automatic start of the issue's latest run, when it was refused for something temporary. */
const refusedAutomatic = (fact, latest) => fact?.autoStart === true && fact.verdict === 'autonomous' && fact.refusal?.state === 'temporary' && latest?.runId === fact.triageRunId ? fact.refusal : null

/** A spending window the start itself would be refused on: the panel's own block tests only the smallest cost. */
function spendingBlock ({ maxCostUsd, state, spending, usage, now }) {
  if (!spending?.active || !usage) return null
  const verdict = admits({ policy: spending.policy, usage, subject: 'run-start', maxCostUsd, concurrent: concurrentStarts(state) })
  return verdict.ok || verdict.limit === 'concurrent' ? null : { kind: 'spending-window', limit: verdict.limit, until: until(verdict.until, nextWindowStart(verdict.limit, now)) }
}

/**
 * What start() or its admission would refuse this playbook for now, beside what holds any start of the issue. `playbook`
 * is null when nothing chose one: then only the modules its triage named are in the way. `wanted` is a start that was
 * refused, tested at its own cost.
 */
function playbookBlocks ({ playbook, facts, wanted, maxCostUsd }, { issueId, level, locked, trees, affected, holder, state, spending, usage, now }) {
  const blocks = []
  if (level === 'assess' && playbook && !ASSESS_PLAYBOOKS.includes(playbook)) blocks.push({ kind: 'report-trust', playbook, until: until(TRUST_ENDS) })
  if (!holder && facts?.holder && facts.holder.issueId !== issueId) blocks.push({ kind: 'checkout-held', playbook, issueId: facts.holder.issueId, runId: facts.holder.runId ?? null, until: until('that run settles') })
  // Modules its triage named that another live run of the pool holds (module-locks.mjs): the start
  // would be refused as occupied, so it waits, and the release wakes the supervisor (capacity-freed).
  // A holder may be a run whose recorded decision waits for the module (`reserved`, since when, behind whom): it is not overtaken.
  // Only a playbook that writes code takes modules.
  if (locked.length && facts?.coding !== false) blocks.push({ kind: 'module-lock', modules: [...new Set(locked.map((c) => c.module))], holders: locked.map(({ module, runId, project: p, issueId, reserved, since, behind, state: s, unreadable, basis }) => ({ module, runId, project: p, issueId, ...(unreadable ? { unreadable, ...(basis ? { basis } : {}) } : {}), ...(reserved ? { reserved: true, since, behind, state: s } : {}) })), until: until('module-lock') })
  // Match the exact requested workspace when known. An unspecific offer
  // follows the project's default coding workspace, just as for module locks.
  if (trees && facts?.coding !== false && (facts?.usesHeadTrees ?? trees.byDefault)) {
    const module = headTreeConflict(trees.active, affected)
    if (trees.unavailable) blocks.push({ kind: 'start-unverified', playbook, reason: trees.unavailable, until: until('the coding HEAD trees can be verified') })
    else if (module) blocks.push({ kind: 'head-tree', playbook, module, reason: conflictMessage(module), until: until('the committed tree, protection or issue scope changes') })
  }
  if (facts?.gate) blocks.push({ kind: 'verification-gate', playbook, cycleId: facts.gate.cycleId, until: until('the full verification cycle ends') })
  if (facts?.held?.length) blocks.push({ kind: 'model-held', playbook, models: facts.held, until: until('the hold ends or a person clears it') })
  if (facts?.unavailable) blocks.push({ kind: 'start-unverified', playbook, reason: facts.unavailable, until: until('what a start of it needs can be read') })
  const spent = wanted ? spendingBlock({ maxCostUsd: maxCostUsd ?? facts?.maxCostUsd ?? null, state, spending, usage, now }) : null
  if (spent) blocks.push(spent)
  return blocks
}

/**
 * One issue's row; `starts`, {startId: {coding, kinds}}, every start of it the supervisor may make again, with what holds
 * each; and for an issue on its way from triage to coding its coding starts, whoever asked (`attribution`, handoffs.mjs).
 */
async function rowOf (project, issue, { state, holders, reportLevels, lookup, codingTrees = {}, moduleConflicts = {}, moduleWaits = {}, recommended = {}, requested = null, refused = {}, spending = null, usage = null, now, outside = false }) {
  const key = keyOf(project, issue.id), latest = issue.latestRun ?? null, blocks = []
  const level = reportLevels[key] ?? 'any'
  if (issue.unreadableNewerRuns?.length) blocks.push({ kind: 'unreadable-run', runs: issue.unreadableNewerRuns, until: until('a person establishes what the unreadable run record holds') })
  // start_run's own test, with the listings standing in for the reads: an issue absent from them is
  // archived or deleted, and neither holds anything up.
  const waiting = await openDependencies(issue, { getIssue: async (p, id) => lookup.get(keyOf(p, id)) ?? null })
  if (waiting.length) blocks.push({ kind: 'dependency', on: waiting.map((d) => d.project === project ? d.id : keyOf(d.project, d.id)), until: until('each prerequisite gets a disposition or is archived') })
  if (latest?.ownerInput && !latest.ownerInput.answered) blocks.push({ kind: 'owner-input', runId: latest.runId, until: until('the owner answers on the issue page') })
  if (level === 'none') blocks.push({ kind: 'report-trust', until: until(TRUST_ENDS) })
  if ((state.launches ?? []).some((a) => ['reserved', 'uncertain'].includes(a.status) && keyOf(a.project, a.issueId) === key)) blocks.push({ kind: 'launch-unresolved', until: until('an operator reconciles the launch') })
  // Keyed on launch inputs this does not read, so it may be out of date: start_run decides.
  for (const [guard, failed] of Object.entries(state.failedLaunches ?? {})) {
    const [p, id] = JSON.parse(guard)
    if (keyOf(p, id) === key) { blocks.push({ kind: 'failed-launch', reason: failed.reason, advisory: true, until: until('the launch inputs change, or an operator authorizes a retry') }); break }
  }
  const startsUsed = state.startsByIssue?.[key] ?? 0
  if (state.limits?.maxStartsPerIssue != null && startsUsed >= state.limits.maxStartsPerIssue) blocks.push({ kind: 'start-limit', used: startsUsed, limit: state.limits.maxStartsPerIssue, until: until('an operator raises maxStartsPerIssue on Start or begins a New session') })
  const holder = holders[project] ?? null
  if (holder && holder.issueId !== issue.id) blocks.push({ kind: 'checkout-held', issueId: holder.issueId, runId: holder.runId ?? null, until: until('that run settles') })

  // Its own run, or a decision of its last run interrupted by a service shutdown: the next start carries that on, and its modules stay reserved meanwhile.
  const wait = moduleWaits[key], interrupted = !latest?.live && wait?.state === 'interrupted' && wait.runId === latest?.runId
  if (latest?.live) blocks.unshift({ kind: 'own-run', runId: latest.runId, status: latest.status, until: until(latest.status === 'paused' ? 'its question is answered' : 'the run settles') })
  if (interrupted) blocks.push({ kind: 'module-lock', waiting: true, interrupted: true, runId: wait.runId, modules: wait.reserved ?? wait.wants ?? [], since: wait.since, until: until('module-lock') })

  // Each start is judged as the playbook it was for, with its own options: a read-only one starts during a freeze, another may seat other models.
  const fact = recommended[key] ?? null, automatic = refusedAutomatic(fact, latest)
  const trees = issue.kind === 'inquiry' ? null : codingTrees[project]
  const reading = { issueId: issue.id, level, trees, affected: issue.sizing?.affectedModules ?? [], locked: moduleConflicts[key] ?? [], holder: holder && holder.issueId !== issue.id, state, spending, usage, now }
  const held = (start, common = blocks) => ({ ...start, blocks: [...common, ...playbookBlocks(start, reading)] })
  const recommendation = { id: startId(fact?.playbook), playbook: fact?.playbook ?? null, facts: fact, wanted: Boolean(automatic), maxCostUsd: automatic?.maxCostUsd ?? null, coding: fact?.coding !== false }
  const starts = standingStarts(refused[key], latest).map((asked) => {
    const { playbook = null, runOptions } = asked, id = startId(playbook, runOptions), same = playbook !== null && id === recommendation.id
    // Kept without its playbook, it says only that the issue was wanted: nothing is filled in from the recommendation.
    if (!playbook) return held({ id, playbook, facts: null, wanted: asked.maxCostUsd != null, maxCostUsd: asked.maxCostUsd ?? null, coding: false, shown: { at: asked.at } })
    return held({ id, playbook, facts: requested ? requested[key]?.[id] ?? { unavailable: 'what the refused start needs was not read' } : null, wanted: true, maxCostUsd: asked.maxCostUsd ?? (same ? recommendation.maxCostUsd : null), coding: Boolean(asked.coding || (same && recommendation.coding)),
      shown: { playbook, ...(Object.keys(runOptions ?? {}).length ? { runOptions } : {}), at: asked.at } })
  })
  if (automatic) {
    const shown = { playbook: fact.playbook, triageRunId: fact.triageRunId, at: automatic.at }, same = starts.find((s) => s.id === recommendation.id)
    if (same) same.shown = shown
    else starts.push(held({ ...recommendation, shown }))
  }
  // On offer is one that could go now, a coding one before a read-only one; else the one asked for last is the row's.
  const free = starts.filter((s) => !s.blocks.length)
  const start = latest?.live ? null : free.find((s) => s.coding) ?? free[0] ?? starts[0] ?? null
  const others = latest?.live ? [] : [...free, ...starts.filter((s) => s.blocks.length)].filter((s) => s !== start)
  const kindsOf = (list) => [...new Set(list.map((b) => b.kind))]

  let rowState
  const all = [...(latest?.live ? blocks : start?.blocks ?? held(recommendation).blocks)]
  if (latest?.live) {
    rowState = 'running'
    // A started run waiting for a module its revision needs: it takes it itself when freed.
    if (wait) all.push({ kind: 'module-lock', waiting: true, runId: wait.runId, modules: wait.wants ?? [], holders: wait.holders ?? [], ...(wait.since ? { since: wait.since } : {}), ...(wait.decision ? { decision: wait.decision } : {}), until: until('module-lock') })
  } else rowState = latest ? 'decide' : all.length ? 'blocked' : 'ready'
  const holding = (list) => outside ? list.filter((b) => !SUPERVISOR_ONLY.includes(b.kind)) : list
  const shownBlocks = holding(all)
  // Whatever else runs on the issue or was asked for, its handoff waits for a coding start: every one it could have, and by
  // whose word. A person's refused request is measured only: it is no offer, no news and no authorization.
  const coding = starts.filter((s) => s.coding), unidentified = starts.filter((s) => !s.playbook), operator = standing(fact?.operator, latest)
  const attribution = fact ? [
    ...coding.map((s) => ({ by: 'supervisor', blockedBy: holding(s.blocks) })),
    ...unidentified.map((s) => ({ by: 'unidentified', blockedBy: holding(s.blocks) })),
    ...(operator ? [{ by: 'operator', blockedBy: [...blocks, ...playbookBlocks({ playbook: operator.playbook, facts: operator.facts }, { ...reading, level: 'any' })].filter((b) => !NOT_FOR_A_PERSON.includes(b.kind)) }] : []),
    ...(coding.some((s) => s.id === recommendation.id) ? [] : [{ by: 'recommended', blockedBy: holding(held(recommendation).blocks) }])
  ] : null

  return { attribution, starts: Object.fromEntries(starts.map((s) => [s.id, { coding: s.coding, kinds: kindsOf(s.blocks), ...(s.shown.triageRunId ? { triageRunId: s.shown.triageRunId } : {}) }])), row: {
    project, id: issue.id, name: issue.name ?? null, priority: issue.priority?.value ?? issue.priority ?? null, state: rowState,
    ...(shownBlocks.length ? { blockedBy: shownBlocks } : {}),
    ...(start ? { refusedStart: start.shown } : {}),
    ...(others.length ? { otherStarts: others.slice(0, DISPLAY_STARTS).map(({ shown: { playbook, runOptions, at }, blocks: b }) => ({ ...(playbook ? { playbook } : { at }), ...(runOptions ? { runOptions } : {}), ...(b.length ? { blockedBy: kindsOf(b) } : {}) })) } : {}),
    ...(others.length > DISPLAY_STARTS ? { otherStartsOmitted: others.length - DISPLAY_STARTS } : {}),
    ...(latest ? { latestRun: { runId: latest.runId, status: latest.status, outcome: latest.outcome ?? null, result: latest.result ?? null, blockedReason: latest.blockedReason ?? null } } : {}),
    ...(level === 'assess' ? { allowedPlaybooks: ASSESS_PLAYBOOKS } : {})
  } }
}

/** Decided order (focus, priority, oldest first), with a prerequisite in the queue always before what waits for it. */
function inDependencyOrder (members, focus) {
  const sorted = [...members].sort((a, b) =>
    (focus.includes(a.project) ? 0 : 1) - (focus.includes(b.project) ? 0 : 1) ||
    (PRIORITY_ORDER[a.issue.priority?.value ?? a.issue.priority] ?? 9) - (PRIORITY_ORDER[b.issue.priority?.value ?? b.issue.priority] ?? 9) ||
    openedAt(a.issue) - openedAt(b.issue) ||
    keyOf(a.project, a.issue.id).localeCompare(keyOf(b.project, b.issue.id)))
  const byKey = new Map(sorted.map((m) => [keyOf(m.project, m.issue.id), m]))
  const seen = new Set(), ordered = []
  const visit = (m) => {
    const key = keyOf(m.project, m.issue.id)
    if (seen.has(key)) return
    seen.add(key)
    for (const dep of m.issue.dependsOn?.issues ?? []) {
      const prerequisite = byKey.get(keyOf(dep.project, dep.id))
      if (prerequisite) visit(prerequisite)
    }
    ordered.push(m)
  }
  for (const m of sorted) visit(m)
  return ordered
}

/**
 * The whole queue: `rows` holds every member. What the session is shown is `shownQueue`'s; detection and `next`
 * work on all of them, so a display limit never hides an issue from a wake.
 *
 * @param issuesByProject  {project: rows}, as issues.listIssues lists them, for every project on the panel
 * @param holders          {project: {issueId, runId} | null}, supervisor.checkoutHolder: a live in-place run. Another issue's ordinary run blocks nothing.
 * @param reportLevels     {project/id: any | assess | none}, for the issues with a report
 * @param ownedIssues      project/id of issues with an open owned run: always in the queue, as in splitByCampaign
 * @param refused          {project/id: at | {at, playbook, runOptions, coding, maxCostUsd, earlier}}: starts refused for something temporary (rememberStart), so an issue with an ended run was asked for
 * @param requested        {project/id: {startId: fact}}: what start() would refuse each of those for, as it was asked for; null when nobody read it
 * @param moduleConflicts  {project/id: [{module, runId, project, issueId}]}: modules its triage named another live run holds
 * @param moduleWaits      {project/id: wait record}: a live run waiting for a module its revision needs (module-locks.mjs)
 * @param recommended      {project/id: fact}: what a finished triage recommends and what start() would refuse it for (recommended-starts.mjs)
 * @param eligibleSince    {project/id: at}: since when each issue has been startable without a break, as the last reading left it; null leaves it out
 *
 * `outsideRows` holds the recommended issues the campaign leaves out, and `attribution` ({project/id: [{by, blockedBy}]})
 * the coding starts each recommended issue could have: `by` the supervisor (asked for or automatic, refused for something
 * temporary), an operator (asked for), or the recommendation nobody may start from here. Both are read by handoffs.mjs
 * only: never shown, offered or news. `starts` is what the next reading's wake is compared by.
 */
export async function buildReadyQueue ({ issuesByProject, codingTrees = {}, modulePools = {}, holders = {}, reportLevels = {}, moduleConflicts = {}, moduleWaits = {}, recommended = {}, requested = null, state, spending = null, usage = null, ownedIssues = [], refused = {}, eligibleSince = null, now = Date.now() }) {
  const campaign = state.campaign ?? null, focus = state.focus ?? []
  const lookup = new Map(), members = [], apart = []
  const outside = { issues: 0, projects: [] }
  for (const [project, rows] of Object.entries(issuesByProject)) {
    for (const issue of rows) lookup.set(keyOf(project, issue.id), { project, ...issue })
    const open = rows.filter((i) => i.kind !== 'inquiry' && !settled(i) && (i.status ?? 'open') === 'open')
    const { outside: left, rest } = splitByCampaign({ type: 'issues-changed', project, issues: open }, { campaign, ownedIssues })
    if (left?.issues.length) { outside.issues += left.issues.length; outside.projects.push(project) }
    for (const issue of left?.issues ?? []) if (recommended[keyOf(project, issue.id)]) apart.push({ project, issue })
    for (const issue of rest?.issues ?? []) members.push({ project, issue })
  }
  const facts = { state, holders, reportLevels, lookup, codingTrees, moduleConflicts, moduleWaits, recommended, requested, refused, spending, usage, now }
  const rows = [], outsideRows = [], attribution = {}, starts = {}
  const add = async (list, project, issue, outside) => {
    const read = await rowOf(project, issue, { ...facts, outside })
    list.push(read.row)
    if (read.attribution) attribution[keyOf(project, issue.id)] = read.attribution
    if (!outside && Object.keys(read.starts).length) starts[keyOf(project, issue.id)] = read.starts
  }
  for (const { project, issue } of inDependencyOrder(members, focus)) await add(rows, project, issue, false)
  for (const { project, issue } of apart) await add(outsideRows, project, issue, true)
  const expiredHeadTrees = Object.entries(codingTrees).flatMap(([project, trees]) => (trees.expired ?? []).map(path => ({ project, path })))
  const because = panelBlocks({ state, spending, usage, now })
  const canStartNow = because.length === 0
  if (eligibleSince && canStartNow) for (const row of rows) if (eligible(row)) row.eligibleSince = eligibleSince[keyOf(row.project, row.id)] ?? new Date(now).toISOString()
  return {
    generatedAt: new Date(now).toISOString(),
    ...(expiredHeadTrees.length ? { expiredHeadTrees } : {}),
    scope: campaign ? { campaign: { projects: campaign.projects ?? [], leaveReporters: campaign.leaveReporters ?? [] } } : { campaign: null, reading: 'no campaign is declared: the whole panel, ordered by focus' },
    canStartNow, because, concurrent: { used: concurrentStarts(state), limit: state.limits?.maxConcurrent ?? null },
    ...capacityOffers({ rows, eligible, lookup, modulePools, state, spending, used: concurrentStarts(state), canStartNow, now }),
    rows, outsideRows, attribution, starts, outside,
    holders: Object.fromEntries(Object.entries(holders).filter(([, h]) => h))
  }
}

/** Offered as next: nothing in the way, and either no run on record or a start already asked for and refused for something temporary. */
export function eligible (row) {
  if (row.blockedBy?.length) return false
  return row.state === 'ready' || (row.state === 'decide' && Boolean(row.refusedStart))
}

/** Where a row ranks under the display cap: one on offer with the ready ones, whatever run it has on record. */
const displayRank = (row) => eligible(row) ? STATE_RANK.ready : STATE_RANK[row.state]

/** The queue as a session keeps it: bounded rows and counts for the rest. `next` and the counts cover every member. */
export function shownQueue (queue) {
  const { rows, outsideRows: _outsideRows, attribution: _attribution, starts: _starts, holders: _holders, ...rest } = queue
  const kept = new Set([...rows].sort((a, b) => displayRank(a) - displayRank(b)).slice(0, DISPLAY_ROWS))
  const omitted = {}
  for (const row of rows) if (!kept.has(row)) omitted[row.state] = (omitted[row.state] ?? 0) + 1
  return {
    ...rest,
    rows: rows.filter((row) => kept.has(row)),
    ...(Object.keys(omitted).length ? { omitted } : {}),
    detail: 'An observation, not a guarantee: start_run re-checks everything. overview and list_issues show every issue, those outside the campaign and those omitted here included.'
  }
}

/** What identifies a reading: the time it was taken changes nothing. */
export const queueFingerprint = (shown) => JSON.stringify({ ...shown, generatedAt: null })

/**
 * What a later reading is compared with: what held each row, what held each of its starts (none: it was free), and the
 * refused automatic starts already seen. A row's own run is named with its starts only, since without one its end offers nothing.
 */
export function queueObservation (queue) {
  const rows = {}, starts = {}, refusals = []
  for (const row of queue.rows) {
    const kinds = (row.blockedBy ?? []).map((b) => b.kind).filter((k) => FREED_AS[k] && k !== 'own-run')
    if (kinds.length) rows[keyOf(row.project, row.id)] = kinds
  }
  for (const [key, list] of Object.entries(queue.starts)) {
    starts[key] = Object.fromEntries(Object.entries(list).map(([id, s]) => [id, s.kinds]))
    for (const s of Object.values(list)) if (s.triageRunId) refusals.push(s.triageRunId)
  }
  return { rows, starts, panel: queue.because.map((b) => b.kind).filter((k) => CAPACITY_PANEL.includes(k)), holders: queue.holders, ...(refusals.length ? { refusals } : {}) }
}

/**
 * What freed since `previous`: every issue that waited for capacity or a prerequisite and could start now,
 * and the next issue to offer. Null when nothing did, including when no earlier reading exists: a baseline is
 * not news. A refused automatic start no earlier reading saw, whose reason is already gone, is news once too.
 *
 * Of an issue with several starts each is compared with itself, so a coding start that becomes free is news while another
 * is on offer. A read-only one is news only when nothing of the issue was free before.
 */
export function freedSince (previous, queue) {
  if (!previous || !queue.canStartNow || !queue.next) return null
  const freed = new Map()
  const add = (project, reason, holder = null) => freed.set(`${project}:${reason}`, { project, reason, ...(holder ? { holder } : {}) })
  for (const row of queue.rows) {
    if (!eligible(row)) continue
    const key = keyOf(row.project, row.id), now = Object.entries(queue.starts[key] ?? {}).filter(([, s]) => !s.kinds.length)
    // No start of it on record then: the row itself is compared, as for an issue nobody asked for.
    const before = now.length ? previous.starts?.[key] : null, someFree = Object.values(before ?? {}).some((kinds) => !kinds.length)
    const ended = before ? now.filter(([, s]) => s.coding || !someFree).flatMap(([id]) => before[id] ?? []) : previous.rows[key] ?? []
    for (const kind of ended) if (FREED_AS[kind]) add(row.project, FREED_AS[kind], kind === 'checkout-held' ? previous.holders?.[row.project] ?? null : null)
    for (const [, s] of now) if (s.triageRunId && !(previous.refusals ?? []).includes(s.triageRunId)) add(row.project, 'refusal-cleared')
    if (previous.panel.includes('concurrency')) add(row.project, 'concurrency-freed')
    if (previous.panel.includes('spending-window')) add(row.project, 'spending-window-rolled')
  }
  if (!freed.size) return null
  return { freed: [...freed.values()], next: queue.next }
}
