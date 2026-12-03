import { deliveryCounts } from '../server/verification-trigger.mjs'

export const name = 'the full verification\'s delivery trigger — deliveries a stage\'s latest automatic cycle left uncovered never start the next one by themselves'

const HOST = 'ssh-config:stage-host'
const FAR = 'ssh-config:far-host'
const at = (hour, minute = '30') => `2026-12-01T${hour}:${minute}:00.000Z`
const delivered = (n, when = at('05'), from = 0) => Array.from({ length: n }, (_, i) => ({ issueId: `i${from + i}`, runId: `r${from + i}`, at: when }))
const entry = (project, host, coverageEstablished, extra = {}) => ({ project, host, coverageEstablished, coverage: { covered: [], indeterminate: [] }, ...extra })
const cycle = (id, hour, projects, extra = {}) => ({ id, trigger: 'deliveries', deliveries: { host: HOST }, frozenAt: at(hour, '00'), startedAt: at(hour, '10'), projects, ...extra })
const count = async (runs, records, { host = HOST, projects = ['app-project', 'framework-project'] } = {}) => (await deliveryCounts({
  stages: [{ host, stage: 'stage', projects }], deliveriesOf: async (p) => p === projects.at(-1) ? runs : [], records, threshold: 10
}))[0]

export default async function (t) {
  const ten = delivered(10)
  const derived = entry('framework-project', HOST, false, { mode: 'derived', coverage: { covered: [], indeterminate: ten.map((r) => ({ runId: r.runId, reason: 'snapshot-differs' })) } })
  const first = cycle('2026-12-01.1', '06', [entry('app-project', HOST, true), derived, entry('far-project', FAR, false)])
  const plusOne = (when) => [...ten, ...delivered(1, when, 10)]

  t.section('the rule (the real cycles are in full-verification-instance.test.mjs 28)')
  t.eq('no automatic cycle yet: due', (await count(ten, [])).due, true)
  const held = await count(ten, [first])
  t.eq('the application established coverage, the derived framework did not: the same ten are held', [held.count, held.due, held.suppressed?.sinceCycle, held.suppressed?.needs], [10, false, first.id, 1])
  t.eq('one made after the cycle began releases it', (await count(plusOne(at('06')), [first])).due, true)
  t.eq('one made between the freeze and the first stage is made after it began', (await count(plusOne(at('06', '05')), [first])).due, true)
  const nine = await count(delivered(9), [first])
  t.eq('below the threshold the count alone decides', [nine.due, nine.suppressed], [false, null])

  t.section('the hard cases')
  const byHand = cycle('2026-12-01.2', '07', first.projects, { trigger: 'hand', deliveries: undefined })
  t.eq('a later hand cycle does not release the same deliveries', (await count(ten, [byHand, first])).due, false)
  const refused = cycle('2026-12-01.1', '06', [entry('app-project', HOST, true), entry('framework-project', HOST, false, { state: 'refused' })])
  t.eq('a refused pool entry is held the same, and one new delivery releases it', [(await count(ten, [refused])).due, (await count(plusOne(at('06')), [refused])).due], [false, true])
  const interrupted = cycle('2026-12-01.1', '06', [], { state: 'interrupted', startedAt: null })
  t.eq('a cycle interrupted before any stage holds, after a hand cycle that cleared the other hold as well', [(await count(ten, [interrupted])).due, (await count(ten, [byHand, interrupted])).due], [false, false])
  const far = (records) => count(ten, records, { host: FAR, projects: ['far-project'] })
  const own = cycle('2026-12-01.2', '07', [], { deliveries: { host: FAR } })
  t.eq('another stage\'s automatic cycle holds nothing here; its own does', [(await far([first])).due, (await far([own, first])).due], [true, false])

  t.section('auditor-1-cycle-order: the latest automatic cycle is the one that began last, whatever order the records are read in')
  // A time zone changed between them: the 10:00 cycle is filed under the next local date, so it is read first.
  const earlier = cycle('2026-12-02.1', '10', first.projects, { frozenAt: at('10', '00'), startedAt: at('10', '05') })
  const later = cycle('2026-12-01.1', '10', first.projects, { frozenAt: at('10', '30'), startedAt: at('10', '35') })
  const between = [...delivered(9), ...delivered(1, at('10', '15'), 9)]
  const misfiled = await count(between, [earlier, later])
  t.eq('the same ten, all made before the later cycle: held by it', [misfiled.due, misfiled.suppressed?.sinceCycle], [false, later.id])
  t.eq('one made after the later cycle began: due', (await count([...between, ...delivered(1, at('10', '40'), 10)], [earlier, later])).due, true)
  const untested = (c) => ({ ...c, projects: [entry('app-project', HOST, false)] })
  const threshold = await count([...between, ...delivered(9, at('10', '20'), 10)], [untested(earlier), untested(later)])
  t.eq('the threshold hold counts from the later cycle too', [threshold.suppressed?.sinceCycle, threshold.suppressed?.needs], [later.id, 10])

  t.section('auditor-1-documented-release: only a later cycle that withheld no commit releases the threshold hold')
  const nothing = cycle('2026-12-01.1', '06', [entry('app-project', HOST, false)])
  const cleared = (extra) => cycle('2026-12-01.2', '07', [entry('app-project', HOST, true, extra)], { trigger: 'hand', deliveries: undefined })
  const eleven = plusOne(at('06'))
  t.eq('withheld: still held; not withheld: due', [(await count(eleven, [cleared({ commitWithheld: {} }), nothing])).suppressed?.needs, (await count(eleven, [cleared(), nothing])).due], [9, true])
}
