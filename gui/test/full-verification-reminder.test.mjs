import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { attentionItems } from '../server/attention.mjs'
import { reminderPart } from '../server/full-verification/reminder.mjs'
import { alertPayload, itemLink } from '../server/notifications/notifier/basics.mjs'
import { createNotifier } from '../server/notifications/notifier.mjs'

/*
 * A full verification is a person's to start; the panel only says when the next is due: the date read from the cycle
 * records, the Needs attention item, and one operator alert per cycle that falls due (docs/tactical-playbooks.md).
 */
export default async function (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-reminder-'))
  try {
    const dir = path.join(root, '.verification')
    const cycle = async (date, file, record) => {
      await fs.mkdir(path.join(dir, date), { recursive: true })
      await fs.writeFile(path.join(dir, date, file), typeof record === 'string' ? record : JSON.stringify(record))
    }
    let now = '2026-12-10T00:00:00.000Z'
    const fv = { verificationDir: dir, clock: { iso: () => now }, remindAfterDays: () => 7, running: null, entrance: { busy: () => false } }
    const { reminder } = reminderPart(fv)

    t.section('when the next cycle is due')
    t.eq('no cycle ever ended here: nothing reminds', await reminder(), null)
    await cycle('2026-12-01', 'cycle.1.json', { id: '2026-12-01.1', state: 'ended', startedAt: '2026-12-01T06:00:00.000Z', verdict: 'green' })
    await cycle('2026-12-01', 'cycle.json', { id: '2026-12-01.2', state: 'ended', startedAt: '2026-12-01T12:00:00.000Z', verdict: 'red' })
    await cycle('2026-12-05', 'cycle.json', { id: '2026-12-05.1', state: 'interrupted', startedAt: '2026-12-05T12:00:00.000Z' })
    await cycle('2026-12-06', 'cycle.json', '{ torn')
    const r = await reminder()
    t.eq('seven days after the latest ended cycle began, a red one included; interrupted and unreadable ones move nothing', [r.last.id, r.dueAt, r.due], ['2026-12-01.2', '2026-12-08T12:00:00.000Z', true])
    now = '2026-12-08T11:59:59.000Z'
    t.eq('not due a second earlier', (await reminder()).due, false)
    now = '2026-12-10T00:00:00.000Z'
    fv.entrance = { busy: () => true }
    t.eq('not due while a cycle\'s run is being started or driven', (await reminder()).due, false)
    fv.entrance = null
    fv.remindAfterDays = () => 0
    t.eq('0 days: no reminder', await reminder(), null)
    fv.remindAfterDays = () => 7

    t.section('the Needs attention item')
    const base = { listProjects: async () => [], listIssues: async () => [] }
    const read = await attentionItems({ ...base, getReminder: reminder, now: Date.parse(now) })
    const item = read.items[0]
    t.eq('one item, keyed by the last cycle and dated by its due time', [read.items.length, item?.kind, item?.key, item?.enteredAt, item?.enteredBasis], [1, 'verification-due', 'verification-due:2026-12-01.2', '2026-12-08T12:00:00.000Z', 'recorded'])
    t.eq('it opens the Full verification page', itemLink(item), '/verification')
    t.eq('not due: no item, a complete reading', [(await attentionItems({ ...base, getReminder: async () => ({ ...r, due: false }) })).items.length, (await attentionItems(base)).complete], [0, true])
    const failed = await attentionItems({ ...base, getReminder: async () => { throw new Error('EACCES') } })
    t.eq('cycle records that cannot be read make the reading incomplete, never an item', [failed.items.length, failed.reminderRead, failed.complete], [0, false, false])

    t.section('the operator alert')
    t.eq('the alert says what is due', alertPayload({ alertId: 'a', createdAt: now, items: [item] }).body, 'full verification due')
    const sent = []
    const clock = { ms: Date.parse('2026-12-08T11:00:00.000Z'), now: () => clock.ms }
    const world = { read: { items: [], unreadProjects: [], unreadRuns: [], questionsRead: true, reminderRead: true } }
    const notifier = createNotifier({ dir: path.join(root, 'alerts'), clock, groupMs: 1000, scanMs: 0, setTimer: () => 1, clearTimer: () => {}, readItems: async () => world.read,
      transport: { publicKey: () => 'k', send: (sub, payload) => { sent.push(payload); return Promise.resolve({ outcome: 'accepted', status: 201, endedAt: new Date(clock.ms).toISOString() }) } } })
    await notifier.start()
    const { createECDH, randomBytes } = await import('node:crypto')
    const ecdh = createECDH('prime256v1')
    await notifier.subscribe({ operator: 'ann', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device-1', keys: { p256dh: ecdh.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } } })
    await notifier.tick({ wait: true })
    world.read = { ...world.read, items: [item] }
    for (let i = 0; i < 5; i++) { clock.ms += 3_600_000; await notifier.tick({ wait: true }) }
    t.eq('one alert however long it waits', sent.length, 1)
    const state = async () => (await notifier.alert(sent[0].alertId)).items[0].state
    t.eq('its page: still waiting', await state(), 'waiting')
    world.read = { ...world.read, items: [] }
    t.eq('handled once a cycle was started', await state(), 'handled')
    world.read = { ...world.read, reminderRead: false }
    t.eq('unknown while the cycle records cannot be read', await state(), 'unknown')
    notifier.stop()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}
