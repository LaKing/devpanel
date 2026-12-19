import { scheduleStages } from '../server/full-verification.mjs'

export default async function (t) {
  const events = []
  const a = { project: 'instance', host: 'a' }
  const b = { project: 'other', host: 'b' }
  const c = { project: 'framework', host: 'c' }
  const hostOf = entry => entry.host
  let release
  const wait = new Promise(resolve => { release = resolve })
  const run = scheduleStages({
    entries: [a, b], pools: [[c, ['instance']]], hostOf,
    drive: async entry => { if (entry === b) await wait; events.push(entry.project) },
    deferred: entry => events.push(entry.project)
  })
  await new Promise(resolve => setImmediate(resolve))
  t.eq('independent host still running', events, ['instance', 'framework'])
  release()
  await run
  const order = []
  await scheduleStages({
    entries: [a, b], pools: [[c, ['instance']]], hostOf: () => 'alias',
    drive: async entry => { order.push(entry.project); await new Promise(resolve => setImmediate(resolve)); order.push('done') },
    deferred: entry => order.push(entry.project)
  })
  t.eq('host aliases serialize including fallback', order, ['instance', 'done', 'other', 'done', 'framework'])
  let drained = false
  await scheduleStages({
    entries: [a, b], pools: [[c, ['instance']]], hostOf,
    drive: async entry => { if (entry === a) throw Error('failed'); await new Promise(resolve => setImmediate(resolve)); drained = true },
    deferred: () => t.ok('failed dependency never drives', false)
  }).then(() => t.ok('must reject', false), error => t.ok('drains sibling before rejecting', drained && error.message === 'failed'))
}
