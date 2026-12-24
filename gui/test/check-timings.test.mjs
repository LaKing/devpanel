import { attemptTiming, commandTotals } from '../server/runtime/check-timings.mjs'
import { attemptRecord } from '../server/runtime/engine.mjs'
import { recordProblem } from '../server/run-export.mjs'

export const name = 'command timings across revisions, smoke continuation, retries and old records'

export default async function (t) {
  const slow = { id: 'build', passed: false, timedOut: true, durationMs: 30, log: 'private.log', run: 'private argument' }
  const first = attemptTiming(attemptRecord({ commands: [slow] }))
  const second = attemptTiming({ commands: [{ ...slow, fromSmoke: 'checks/001' }, { id: 'build', passed: true, durationMs: 5 }] })
  t.eq('no command text or log in history', Object.keys(first.commands[0]), ['id', 'durationMs', 'passed', 'timedOut', 'interrupted'])
  const a = commandTotals()
  a.history([{ tier: 'modules', runs: [{}, first, second] }, { tier: 'targeted', runs: [attemptTiming({ commands: [{ id: 'build', passed: true }] })] }])
  const b = commandTotals()
  b.absorb(a.report())
  b.absorb(undefined)
  b.history([{ tier: 'modules', runs: [second] }])
  t.eq('duration covers executions only and missing times stay visible', b.report(), { recorded: 4, unrecorded: 1, groups: [
    { tier: 'modules', id: 'build', count: 3, measured: 3, durationMs: 40, failed: 1, timedOut: 1 },
    { tier: 'targeted', id: 'build', count: 1, measured: 0, durationMs: 0, failed: 0, timedOut: 0 }
  ] })
  t.eq('no invented historical samples', commandTotals().report(), undefined)
  for (const commands of [null, {}, [null], [{ ...slow, durationMs: -1 }], [{ ...slow, timedOut: 'yes' }], [{ ...slow, passed: 'no' }]]) {
    const problem = recordProblem({ runId: 'sample', checkHistory: [{ runs: [{ commands }] }] })
    t.ok('do not export malformed command timing', problem?.startsWith('checkHistory[0].runs[0].commands'), problem)
  }
}
