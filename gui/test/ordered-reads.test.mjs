import { orderedReads } from '../server/runtime/ordered-reads.mjs'
import { readCheckouts } from '../server/runtime/full-verification-snapshot.mjs'

export default async function (t) {
  let active = 0
  let peak = 0
  const items = ['one', 'two', 'bad', 'three']
  const result = await readCheckouts([...items, 'one'], { git: async ([, checkout]) => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    if (checkout === 'bad') throw Error('unreadable')
    return ''
  } })
  t.eq('bounded overlap', peak, 3)
  t.eq('checkout order and per-checkout errors preserved', result.checkouts.map(x => x.error ?? x.checkout), ['one', 'two', 'unreadable', 'three'])
  const log = []
  await orderedReads([1, 2, 3], 2, async id => {
    if (id === 1) throw Error('failed')
    await new Promise(resolve => setImmediate(resolve))
    log.push(id)
  }).then(() => t.ok('must reject', false), error => t.eq('drains only started reads', [error.message, ...log], ['failed', 2]))

  const first = Promise.withResolvers()
  await orderedReads([0, 1, 2], 2, async id => {
    if (id === 0) return
    if (id === 1) await first.promise
    if (id === 2) first.resolve()
    throw Error('input ' + id)
  }).then(() => t.ok('must reject both errors', false), error => t.eq('input order also for errors', error.message, 'input 1'))
  await orderedReads([1], 0, () => 1).then(() => t.ok('a missing pool cannot silently skip a read', false),
    error => t.ok('a missing pool fails closed', error instanceof RangeError))
}
