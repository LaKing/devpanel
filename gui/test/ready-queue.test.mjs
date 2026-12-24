import { openDependencies } from '../server/issue-dependencies.mjs'
import { buildReadyQueue, freedSince, queueFingerprint, queueObservation, shownQueue, startId } from '../server/ready-queue.mjs'

export const name = 'the ready queue: order, what blocks each issue and until when, campaign scope, what freed'

const P = 'p'
const state = (over = {}) => ({ campaign: null, focus: [], starts: 0, startsByIssue: {}, launches: [], failedLaunches: {}, limits: { maxRuns: 10, maxConcurrent: 3, maxStartsPerIssue: 2 }, ...over })
const issue = (id, over = {}) => ({ id, name: id, status: 'open', openedOn: '2026-01-01', ...over })
const on = (...ids) => ({ issues: ids.map((id) => (id.includes('/') ? { project: id.split('/')[0], id: id.split('/')[1] } : { project: P, id })) })
const row = (queue, id) => queue.rows.find((r) => r.id === id)
const kinds = (r) => (r.blockedBy ?? []).map((b) => b.kind)
const build = (rows, over = {}) => buildReadyQueue({ issuesByProject: { [P]: rows }, state: state(), ...over })

export default async function (t) {
  t.section('dependency order: a prerequisite precedes what waits for it, whatever their priority')
  {
    const q = await build([
      issue('urgent-waiter', { priority: { value: 'urgent' }, dependsOn: on('low-prereq') }),
      issue('normal', { priority: { value: 'normal' } }),
      issue('low-prereq', { priority: { value: 'low' }, openedOn: '2026-03-01' }),
      issue('older', { priority: { value: 'normal' }, openedOn: '2025-01-01' })
    ])
    t.eq('the order', q.rows.map((r) => r.id), ['low-prereq', 'urgent-waiter', 'older', 'normal'])
    t.eq('next is the first ready row', q.next?.id, 'low-prereq')
    t.eq('the waiter is blocked by it', row(q, 'urgent-waiter').blockedBy[0].on, ['low-prereq'])
    const cycle = await build([issue('a', { dependsOn: on('b') }), issue('b', { dependsOn: on('a') })])
    t.eq('a cycle does not hang or drop a row', cycle.rows.map((r) => r.id).sort(), ['a', 'b'])
  }

  t.section('a slot plan respects prerequisites, remaining starts and module sharing between projects')
  {
    const sized = (id, m, more = {}) => issue(id, { sizing: { affectedModules: [m] }, ...more })
    const members = { p: [sized('a', 'lib/a'), sized('b', 'lib/b'), issue('c', { dependsOn: on('a') })], other: [sized('d', 'lib/a'), sized('e', 'lib/e')] }
    const plan = overrides => buildReadyQueue({ issuesByProject: members, modulePools: { p: 'pool', other: 'pool' }, state: state(overrides) })
    t.eq('no overlap or blocked dependent', (await plan()).nextBatch.map(m => m.id).sort(), ['b', 'd', 'e'])
    t.eq('limit session starts', (await plan({ starts: 9 })).nextBatch.length, 1)
    t.eq('pending reservation consumes capacity', (await plan({ launches: [{ status: 'reserved' }] })).nextBatch.length, 2)
    t.eq('a full panel offers none', (await plan({ starts: 10 })).nextBatch, [])
    const now = Date.now()
    const old = { status: 'blocked', runId: 'r2', endedAt: new Date(now - 1000).toISOString(), blockedReason: 'checks-repeated' }
    const repeats = ['r1', 'r2'].map(runId => ({ runId, at: old.endedAt, blocking: [{ module: 'lib/a', test: 'a/save' }] }))
    const q = await build([issue('a', { latestRun: old, priority: 'urgent', recentCheckBlocks: repeats }), issue('b')],
      { now, refused: { 'p/a': new Date(now).toISOString() } })
    t.eq('ready independent work ahead of a stalled retry', q.nextBatch.map(i => i.id), ['b', 'a'])
    t.eq('recurrence on separate runs shown', [q.recurring?.[0]?.test, q.recurring?.[0]?.runs], ['a/save', 2])
  }

  t.section('what is a member: open, undecided issues; never an inquiry')
  {
    const q = await build([issue('open'), issue('decided', { disposition: { value: 'resolved' } }), issue('inquiry', { kind: 'inquiry' }), issue('closed', { status: 'resolved' })])
    t.eq('only the open issue', q.rows.map((r) => r.id), ['open'])
  }

  t.section('a dependency reads as start_run reads it')
  {
    const rows = [issue('w1', { dependsOn: on('open-one') }), issue('w2', { dependsOn: on('decided') }), issue('w3', { dependsOn: on('gone') }), issue('w4', { dependsOn: on('o/other') }),
      issue('open-one'), issue('decided', { disposition: { value: 'resolved' } })]
    const other = [issue('other')]
    const q = await buildReadyQueue({ issuesByProject: { [P]: rows, o: other }, state: state() })
    const all = new Map([...rows.map((i) => [`${P}/${i.id}`, i]), ...other.map((i) => [`o/${i.id}`, i])])
    for (const id of ['w1', 'w2', 'w3', 'w4']) {
      const open = await openDependencies(rows.find((i) => i.id === id), { getIssue: async (p, i) => all.get(`${p}/${i}`) ?? null })
      t.eq(`${id}: blocked exactly when openDependencies says so`, kinds(row(q, id)).includes('dependency'), open.length > 0)
    }
    t.eq('another project\'s prerequisite is named with its project', row(q, 'w4').blockedBy[0].on, ['o/other'])
  }

  t.section('every kind of block says what ends it; a time only where one is known')
  {
    const failed = JSON.stringify([P, 'guarded', 'input-key'])
    const q = await buildReadyQueue({
      issuesByProject: { [P]: [
        issue('own', { latestRun: { runId: 'r1', status: 'running', live: true } }),
        issue('paused', { latestRun: { runId: 'r2', status: 'paused', live: true } }),
        issue('owner', { latestRun: { runId: 'r3', status: 'completed', live: false, ownerInput: { answered: false } } }),
        issue('answered', { latestRun: { runId: 'r4', status: 'completed', live: false, ownerInput: { answered: true } } }),
        issue('trust', { report: { trust: 'anonymous' } }),
        issue('assess', { report: { trust: 'request' } }),
        issue('launch'), issue('guarded'), issue('limit'), issue('unreadable', { unreadableNewerRuns: ['r9'] })
      ], free: [issue('free')] },
      holders: { [P]: { issueId: 'own', runId: 'r1' } },
      reportLevels: { [`${P}/trust`]: 'none', [`${P}/assess`]: 'assess' },
      state: state({ launches: [{ project: P, issueId: 'launch', status: 'uncertain' }], failedLaunches: { [failed]: { reason: 'preflight-refused' } }, startsByIssue: { [`${P}/limit`]: 2 } })
    })
    t.eq('a live run is running, not blocked', [row(q, 'own').state, kinds(row(q, 'own'))], ['running', ['own-run']])
    t.ok('a paused run waits for its answer', /answered/.test(row(q, 'paused').blockedBy[0].until.event))
    t.eq('an ended run is a decision, and keeps its blocks', [row(q, 'answered').state, kinds(row(q, 'answered'))], ['decide', ['checkout-held']])
    t.ok('owner input', kinds(row(q, 'owner')).includes('owner-input'))
    t.ok('report trust', kinds(row(q, 'trust')).includes('report-trust'))
    t.eq('assess stays startable, for what it may start', row(q, 'assess').allowedPlaybooks, ['triage', 'analysis'])
    t.ok('an unresolved launch', kinds(row(q, 'launch')).includes('launch-unresolved'))
    t.eq('a failed-launch guard is advisory, with its reason', (({ reason, advisory }) => [reason, advisory])(row(q, 'guarded').blockedBy.find((b) => b.kind === 'failed-launch')), ['preflight-refused', true])
    t.ok('the per-issue limit', kinds(row(q, 'limit')).includes('start-limit'))
    t.ok('an unreadable run', kinds(row(q, 'unreadable')).includes('unreadable-run'))
    const busy = row(q, 'trust').blockedBy.find((b) => b.kind === 'checkout-held')
    t.eq('checkout-held names the holder', [busy.issueId, busy.runId], ['own', 'r1'])
    const beside = await build([issue('live-one', { latestRun: { runId: 'r1', status: 'running', live: true } }), issue('next-one')], {})
    t.eq('another issue\'s ordinary run blocks nothing: the next issue is ready', [row(beside, 'next-one').state, kinds(row(beside, 'next-one'))], ['ready', []])
    t.eq('and is offered', beside.next?.id, 'next-one')
    const everyBlock = q.rows.flatMap((r) => r.blockedBy ?? [])
    t.ok('each block has an event and no invented time', everyBlock.every((b) => typeof b.until.event === 'string' && b.until.at === null))
    t.eq('another project is free', [row(q, 'free').state, q.next?.id], ['ready', 'free'])
  }

  t.section('what stops every start is said once, and only a spending window has a time')
  {
    const full = await build([issue('a')], { state: state({ limits: { maxRuns: 10, maxConcurrent: 1, maxStartsPerIssue: 2 }, launches: [{ project: 'x', issueId: 'y', status: 'reserved' }] }) })
    t.eq('concurrency', [full.canStartNow, full.because.map((b) => b.kind), full.next], [false, ['concurrency'], null])
    t.eq('the row itself is not repeated as blocked', row(full, 'a').state, 'ready')
    t.eq('session starts', (await build([issue('a')], { state: state({ starts: 10 }) })).because.map((b) => b.kind), ['session-starts'])
    t.eq('finishing', (await build([issue('a')], { state: state({ finishing: true }) })).because.map((b) => b.kind), ['finishing'])
    const window = { starts: 1, unpricedRuns: 0, committedUsdMicros: 0, overageUsdMicros: 0, committedUsd: 0, overageUsd: 0 }
    const limits = { starts: 1, usd: 100, unpricedRuns: 100, unpricedCalls: 100 }
    const spent = await build([issue('a')], { now: Date.parse('2026-11-03T12:00:00Z'), usage: { day: window, month: { ...window, starts: 0 } },
      spending: { active: true, policy: { enforceAllowances: true, concurrent: 10, perWakeCalls: 10, daily: limits, monthly: { ...limits, starts: 100 } } } })
    t.eq('a spent window', spent.because.map((b) => [b.kind, b.limit, b.until.at]), [['spending-window', 'daily.starts', '2026-11-04T00:00:00.000Z']])
    const accounting = await build([issue('a')], { usage: { day: window, month: window }, spending: { active: true, policy: { enforceAllowances: false, concurrent: 10, perWakeCalls: 10, daily: limits, monthly: limits } } })
    t.eq('accounting only stops nothing', accounting.canStartNow, true)
  }

  t.section('campaign: membership of this reading; what it leaves out is counted')
  {
    const issuesByProject = { [P]: [issue('a'), issue('reported', { report: { reporter: 'someone', trust: 'fault' } })], o: [issue('b')] }
    const none = await buildReadyQueue({ issuesByProject, state: state() })
    t.eq('no campaign: the whole panel', none.rows.map((r) => r.id).sort(), ['a', 'b', 'reported'])
    t.eq('and says so', none.scope.campaign, null)
    t.eq('focus orders it', (await buildReadyQueue({ issuesByProject, state: state({ focus: ['o'] }) })).rows[0].id, 'b')
    const projects = await buildReadyQueue({ issuesByProject, state: state({ campaign: { projects: ['o'], leaveReporters: [] } }) })
    t.eq('declared projects', [projects.rows.map((r) => r.id), projects.outside], [['b'], { issues: 2, projects: [P] }])
    const reporters = await buildReadyQueue({ issuesByProject, state: state({ campaign: { projects: [], leaveReporters: ['someone'] } }) })
    t.eq('left reporters', reporters.rows.map((r) => r.id).sort(), ['a', 'b'])
    const owned = await buildReadyQueue({ issuesByProject, ownedIssues: [`${P}/a`], state: state({ campaign: { projects: ['o'], leaveReporters: [] } }) })
    t.ok('an issue with an open owned run stays in', owned.rows.some((r) => r.id === 'a'))
  }

  t.section('what a session is shown is bounded and counted; detection works on every member')
  {
    const rows = Array.from({ length: 40 }, (_, n) => issue(`trust-${String(n).padStart(2, '0')}`, { report: { trust: 'anonymous' }, openedOn: '2026-01-01' }))
    rows.push(issue('z-newest', { openedOn: '2026-06-01' }))
    const reportLevels = Object.fromEntries(rows.filter((i) => i.report).map((i) => [`${P}/${i.id}`, 'none']))
    const blocked = await build(rows, { holders: { [P]: { issueId: 'x', runId: 'rx' } }, reportLevels })
    const shown = shownQueue(blocked)
    t.eq('thirty rows are shown', shown.rows.length, 30)
    t.eq('the rest are counted by state', shown.omitted, { blocked: 11 })
    t.ok('the eligible issue is beyond the cap', !shown.rows.some((r) => r.id === 'z-newest'))
    const previous = queueObservation(blocked)
    t.eq('yet it is observed', previous.rows[`${P}/z-newest`], ['checkout-held'])
    const free = await build(rows, { reportLevels })
    const found = freedSince(previous, free)
    t.eq('and freeing it is found', [found?.next.id, found?.freed], ['z-newest', [{ project: P, reason: 'checkout-released', holder: { issueId: 'x', runId: 'rx' } }]])
    t.ok('a ready row is kept over blocked ones when shown', shownQueue(free).rows.some((r) => r.id === 'z-newest'))
  }

  t.section('freedSince: only an issue that waited, and only when it could start now')
  {
    const a = issue('a'), holders = { [P]: { issueId: 'x', runId: 'rx' } }
    const busy = queueObservation(await build([a], { holders }))
    const free = await build([a])
    t.eq('no earlier reading is a baseline, not news', freedSince(null, free), null)
    t.eq('nothing waited', freedSince(queueObservation(free), free), null)
    t.eq('still busy', freedSince(busy, await build([a], { holders })), null)
    t.eq('finishing', freedSince(busy, await build([a], { state: state({ finishing: true }) })), null)
    t.eq('no starts left', freedSince(busy, await build([a], { state: state({ starts: 10 }) })), null)
    const prereq = queueObservation(await build([issue('w', { dependsOn: on('d') }), issue('d', { latestRun: { runId: 'r', status: 'completed' } })]))
    const settledQueue = await build([issue('w', { dependsOn: on('d') }), issue('d', { latestRun: { runId: 'r', status: 'completed' }, disposition: { value: 'resolved' } })])
    t.eq('a prerequisite settling', freedSince(prereq, settledQueue)?.freed, [{ project: P, reason: 'dependency-settled' }])
    const limits = { maxRuns: 10, maxConcurrent: 1, maxStartsPerIssue: 2 }
    const full = queueObservation(await build([a], { state: state({ limits, launches: [{ project: 'x', issueId: 'y', status: 'reserved' }] }) }))
    t.eq('a concurrency slot', freedSince(full, await build([a], { state: state({ limits }) }))?.freed, [{ project: P, reason: 'concurrency-freed' }])
    const rerun = issue('d', { latestRun: { runId: 'r', status: 'blocked' } })
    const rerunBusy = queueObservation(await build([rerun], { holders }))
    t.eq('an issue with an ended run is not offered', freedSince(rerunBusy, await build([rerun])), null)
    const refused = { [`${P}/d`]: 'now' }
    t.eq('unless a start of it was refused as occupied', freedSince(rerunBusy, await build([rerun], { refused }), { refused })?.next.id, 'd')
  }

  t.section('a reading is identified by what it says, not when it was taken')
  {
    const one = await build([issue('a')], { now: 1000 }), two = await build([issue('a')], { now: 2000 })
    t.eq('time changes nothing', queueFingerprint(shownQueue(one)), queueFingerprint(shownQueue(two)))
    t.ok('a change does', queueFingerprint(shownQueue(one)) !== queueFingerprint(shownQueue(await build([issue('a'), issue('b')]))))
  }

  // A finished triage recommends a playbook; its automatic start was refused for something temporary.
  const triaged = (id, over = {}) => issue(id, { latestRun: { runId: `t-${id}`, status: 'completed', live: false }, ...over })
  const fact = (id, over = {}) => ({ [`${P}/${id}`]: { waiting: true, triageRunId: `t-${id}`, playbook: 'prompt', verdict: 'autonomous', autoStart: true, refusal: { state: 'temporary', at: '2026-01-02T00:00:00.000Z' }, gate: null, held: [], maxCostUsd: 2, ...over } })

  t.section('a temporarily refused automatic start is on offer again, and only that')
  {
    const open = await build([triaged('a')], { recommended: fact('a') })
    t.eq('offered, still a row that had a run', [open.next?.id, open.rows[0].state, open.rows[0].refusedStart.playbook], ['a', 'decide', 'prompt'])
    for (const [label, over, row = {}] of [
      ['a final refusal', { refusal: { state: 'final' } }], ['an unrecognised one', { refusal: { state: 'unrecognised' } }], ['no refusal', { refusal: null }],
      ['autoStart off', { autoStart: false }], ['a verdict that is not autonomous', { verdict: 'too-large' }], ['a newer run', {}, { latestRun: { runId: 'later', status: 'failed', live: false } }]
    ]) t.eq(`${label}: not offered`, (await build([triaged('a', row)], { recommended: fact('a', over) })).next, null)
    const refused = { [`${P}/a`]: '2026-01-03T00:00:00.000Z' }, later = { latestRun: { runId: 'later', status: 'failed', live: false, startedAt: '2026-01-04T00:00:00.000Z' } }
    t.eq('a refused start_run no longer counts once a later run began', (await build([triaged('a', later)], { refused })).next, null)
  }

  t.section('each thing that held it frees it once')
  {
    const cases = [
      ['verification-ended', { recommended: fact('a', { gate: { cycleId: 'c' } }) }, 'verification-gate'],
      ['model-available', { recommended: fact('a', { held: [{ model: 'm', role: 'planner', until: null }] }) }, 'model-held'],
      ['checkout-released', { recommended: fact('a'), holders: { [P]: { issueId: 'x', runId: 'r' } } }, 'checkout-held'],
      ['module-lock-released', { recommended: fact('a'), moduleConflicts: { [`${P}/a`]: [{ module: 'm', runId: 'r' }] } }, 'module-lock']
    ]
    const free = await build([triaged('a')], { recommended: fact('a') })
    for (const [reason, over, kind] of cases) {
      const held = await build([triaged('a')], over)
      t.eq(`${kind}: not offered`, [held.next, kinds(held.rows[0])], [null, [kind]])
      t.eq(`${reason}: told`, freedSince(queueObservation(held), free)?.freed.map((f) => f.reason), [reason])
    }
    t.eq('then it is no news', freedSince(queueObservation(free), free), null)
    t.eq('one nobody saw refused is news once', freedSince(queueObservation(await build([])), free)?.freed.map((f) => f.reason), ['refusal-cleared'])
    const fresh = await build([issue('a')], { recommended: {} })
    t.eq('a gate is said of the recommended playbook only: an issue without one can be triaged meanwhile', fresh.next?.id, 'a')
  }

  t.section('a start is held by what is in the way of ITS playbook')
  {
    const key = `${P}/a`, at = '2026-01-03T00:00:00.000Z', off = { autoStart: false, refusal: null }
    const held = [{ model: 'm', role: 'planner', until: null }], lock = { moduleConflicts: { [key]: [{ module: 'm', runId: 'r' }] } }
    const own = (over) => ({ coding: true, gate: null, held: [], maxCostUsd: 2, ...over })
    const ask = (playbook, facts, over = {}) => build([triaged('a')], { recommended: fact('a', off), refused: { [key]: { at, playbook, coding: facts?.coding ?? false } }, requested: facts ? { [key]: { [startId(playbook)]: facts } } : {}, ...over })
    const reading = await ask('triage', own({ coding: false }), { recommended: fact('a', { ...off, gate: { cycleId: 'c' }, held }), ...lock })
    t.eq('a refused read-only start is offered while the recommended coding one is held', [reading.next?.id, reading.next?.refusedStart], ['a', { playbook: 'triage', at }])
    t.eq('whose own waiting is kept apart, and is not sent to the model', [reading.attribution[key].map((s) => [s.by, s.blockedBy.map((b) => b.kind)]), 'attribution' in shownQueue(reading)], [[['recommended', ['module-lock', 'verification-gate', 'model-held']]], false])
    const other = await ask('refactoring', own({ held }))
    t.eq('another playbook than the recommended one waits for its own seat\'s model', [other.next, other.rows[0].blockedBy?.map((b) => [b.kind, b.playbook])], [null, [['model-held', 'refactoring']]])
    const unread = await ask('refactoring', null), read = await ask('refactoring', own())
    t.eq('one whose conditions were not read is not offered', [unread.next, kinds(unread.rows[0])], [null, ['start-unverified']])
    t.eq('and is news once they are', freedSince(queueObservation(unread), read)?.freed.map((f) => f.reason), ['start-verified'])
    t.eq('nor one of which a part could not be read', kinds((await ask('refactoring', own({ unavailable: 'x' }))).rows[0]), ['start-unverified'])
    const assess = { reportLevels: { [key]: 'assess' } }
    const trust = await build([triaged('a')], { recommended: fact('a'), ...assess })
    t.eq('an assess-only report: its refused coding start is not offered', [trust.next, trust.rows[0].blockedBy?.map((b) => [b.kind, b.playbook])], [null, [['report-trust', 'prompt']]])
    t.eq('its refused triage is', (await ask('triage', own({ coding: false }), assess)).next?.id, 'a')
    const two = await build([triaged('a')], { recommended: fact('a'), refused: { [key]: { at, playbook: 'refactoring', coding: true } }, requested: { [key]: { [startId('refactoring')]: own({ held }) } } })
    t.eq('of two refused starts the one that can go is offered', two.next?.refusedStart?.playbook, 'prompt')
    t.eq('a release waits for a release', kinds((await ask('deployment', own({ coding: false, holder: { issueId: 'x', runId: 'r' } }))).rows[0]), ['checkout-held'])
    t.eq('outside the campaign it is no offer', (await ask('refactoring', own(), { state: state({ campaign: { projects: ['o'], leaveReporters: [] } }) })).next, null)
  }

  t.section('a spending window is tested at what the refused start costs')
  {
    const room = { usd: 100, starts: 100, unpricedRuns: 100 }
    const spending = { active: true, policy: { concurrent: 9, enforceAllowances: true, daily: { ...room, usd: 5 }, monthly: room } }
    const used = (usd) => ({ day: { committedUsdMicros: usd * 1e6, committedUsd: usd, starts: 0, unpricedRuns: 0 }, month: { committedUsdMicros: usd * 1e6, committedUsd: usd, starts: 0, unpricedRuns: 0 } })
    const held = await build([triaged('a')], { recommended: fact('a'), spending, usage: used(4) })
    t.eq('4 of 5 committed and 2 wanted: held, though a smaller start would pass', [held.canStartNow, held.next, kinds(held.rows[0])], [true, null, ['spending-window']])
    const free = await build([triaged('a')], { recommended: fact('a'), spending, usage: used(0) })
    t.eq('told when the window rolls', freedSince(queueObservation(held), free)?.freed.map((f) => f.reason), ['spending-window-rolled'])
    const refused = { [`${P}/a`]: { at: '2026-01-03T00:00:00.000Z', maxCostUsd: 2 } }
    t.eq('a refused start_run likewise, at its own cost', kinds((await build([triaged('a')], { refused, spending, usage: used(4) })).rows[0]), ['spending-window'])
  }

  t.section('a refusal kept with its time only takes no cost or playbook from the recommendation')
  {
    const room = { usd: 100, starts: 100, unpricedRuns: 100 }, at = '2026-01-03T00:00:00.000Z'
    const spending = { active: true, policy: { concurrent: 9, enforceAllowances: true, daily: { ...room, usd: 5 }, monthly: room } }
    const used = { committedUsdMicros: 4e6, committedUsd: 4, starts: 0, unpricedRuns: 0 }
    const queue = await build([triaged('a')], { recommended: fact('a'), refused: { [`${P}/a`]: at }, spending, usage: { day: used, month: used } })
    t.eq('the automatic start waits for the window, the unnamed one does not', [queue.next?.refusedStart, queue.next?.otherStarts], [{ at }, [{ playbook: 'prompt', blockedBy: ['spending-window'] }]])
  }

  t.section('oldest first among equals, shown among the ready ones, and since when')
  {
    const recommended = { ...fact('old'), ...fact('new'), ...fact('urgent') }
    const rows = [triaged('new', { openedOn: '2026-01-05' }), triaged('old', { openedOn: '2026-01-02' })]
    t.eq('the oldest', (await build(rows, { recommended })).next.id, 'old')
    t.eq('priority still goes before age', (await build([...rows, triaged('urgent', { openedOn: '2026-01-09', priority: { value: 'urgent' } })], { recommended })).next.id, 'urgent')
    t.eq('focus before both', (await buildReadyQueue({ issuesByProject: { [P]: rows, o: [issue('b', { openedOn: '2026-01-09' })] }, recommended, state: state({ focus: ['o'] }) })).next.id, 'b')
    const many = [...Array.from({ length: 35 }, (_, n) => issue(`r-${n}`, { openedOn: '2026-01-01', report: {} })), triaged('old', { openedOn: '2026-01-02' })]
    const reportLevels = Object.fromEntries(many.filter((i) => i.report).map((i) => [`${P}/${i.id}`, 'none']))
    t.ok('the display cap keeps it', shownQueue(await build(many, { recommended, reportLevels })).rows.some((r) => r.id === 'old'))
    const since = await build([triaged('old')], { recommended, eligibleSince: { [`${P}/old`]: '2026-01-03T00:00:00.000Z' } })
    t.eq('since when it could start is carried over', since.next.eligibleSince, '2026-01-03T00:00:00.000Z')
  }

  t.section('outside the campaign: read for attribution, never shown or offered')
  {
    const queue = await build([triaged('a')], { recommended: fact('a', { gate: { cycleId: 'c' } }), state: state({ campaign: { projects: ['o'], leaveReporters: [] }, startsByIssue: { [`${P}/a`]: 9 } }) })
    t.eq('its own row, without the limits of the supervisor\'s starts', [queue.rows.length, kinds(queue.outsideRows[0])], [0, ['verification-gate']])
    t.ok('the model is not sent it', !('outsideRows' in shownQueue(queue)))
  }
}
