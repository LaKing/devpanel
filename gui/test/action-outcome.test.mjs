import { waitingNotice } from '../src/action-outcome.js'

export const name = 'action outcome — an action accepted to wait for a full verification is a notice, never an error'

export default async function (t) {
  t.section('a waiting answer reads as accepted work in progress, naming the cycle and what it waits to do')
  t.eq('finalize / delivery', waitingNotice({ status: 'waiting', cycleId: '2026-11-25.1', waitingFor: 'delivery' }), 'Accepted: waiting for full verification 2026-11-25.1 before delivering. It goes on by itself when the cycle ends.')
  t.eq('reconcile', waitingNotice({ status: 'waiting', cycleId: '2026-11-25.1', waitingFor: 'reconcile' }), 'Accepted: waiting for full verification 2026-11-25.1 before reconciling. It goes on by itself when the cycle ends.')
  t.eq('integrate', waitingNotice({ status: 'waiting', cycleId: '2026-11-25.1', waitingFor: 'integrate' }), 'Accepted: waiting for full verification 2026-11-25.1 before merging. It goes on by itself when the cycle ends.')
  t.eq('integration recovery', waitingNotice({ status: 'waiting', cycleId: 'c', waitingFor: 'integration-reconcile' }), 'Accepted: waiting for full verification c before merging. It goes on by itself when the cycle ends.')
  t.eq('no cycle id: no double space', waitingNotice({ status: 'waiting' }), 'Accepted: waiting for full verification before delivering. It goes on by itself when the cycle ends.')

  t.section('waiting for modules names the holder, or the file nobody can read')
  const waits = (holders) => waitingNotice({ status: 'waiting', waitingFor: 'modules', modules: ['@c/x'], holders })
  t.eq('held by a run', waits([{ module: '@c/x', runId: 'r1' }]), 'Accepted: waiting for @c/x, held by run r1, before delivering. It goes on by itself.')
  t.eq('no run known: none is named', waits([{ module: '@c/x', runId: null }]), 'Accepted: waiting for @c/x, before delivering. It goes on by itself.')
  t.eq('a lock file that cannot be read', waits([{ module: '@c/x', runId: null, unreadable: { file: '/locks/k.lock', error: 'it is empty' } }]), 'Accepted: waiting for @c/x before delivering, but /locks/k.lock cannot be read (it is empty). An operator has to restore or remove that file; then it goes on by itself.')

  t.section('anything else is not a waiting notice')
  t.eq('completed', waitingNotice({ status: 'completed' }), null)
  t.eq('blocked', waitingNotice({ status: 'blocked', blockedReason: 'delivery-failed' }), null)
  t.eq('nothing', waitingNotice(undefined), null)
}
