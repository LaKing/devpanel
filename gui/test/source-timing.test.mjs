import { sourceTimer, sourceTimingOf } from '../server/runtime/source-timing.mjs'

export default async function (t) {
  let now = 10
  const timer = sourceTimer({ now: () => now })
  await timer.measure('artifactMs', async () => {
    now += 1
    await timer.measure('gateMs', () => { now += 15 })
    now += 2
  })
  await timer.measure('selectionMs', () => { now += 7 })
  await timer.measure('gateMs', () => { now += 5 })
  await timer.measure('lockMs', () => { now += 6 })
  await timer.measure('destinationMs', () => { now += 9 })
  await timer.measure('destinationMs', () => { now += 5; throw Error('unreadable') }).catch(() => {})
  now += 8
  const expected = { totalMs: 58, artifactMs: 3, selectionMs: 7, gateMs: 20, lockMs: 6, destinationMs: 14, applicationMs: 8, destinationReads: 2 }
  t.eq('gate time leaves publication, failed reads return to application', timer.finish(), expected)
  const read = sourceTiming => sourceTimingOf({ delivery: { action: 'apply-to-source', sourceTiming } })
  t.eq('older runs and unbalanced records have no timing', [read(null), read({ ...expected, totalMs: 10 }), read({ ...expected, destinationReads: -1 })], [null, null, null])
  t.eq('the export keeps the measurement alone', read({ ...expected, file: 'private' }), expected)
}
