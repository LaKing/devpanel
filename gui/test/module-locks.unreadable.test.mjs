import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'

import { startRun, releaseWorkspace } from '../server/runtime/launch.mjs'
import { currentOwner } from '../server/runtime/lock.mjs'
import { dropReservation, identifyHolder, lockRefusal, oweEnded, poolDirectory, readPoolLocks, releaseModules, reserveModules, takeModules, writeWait } from '../server/runtime/module-locks.mjs'
import { persistence } from '../server/runtime/persistence.mjs'
import { explainRun } from '../server/runtime/run-explanation.mjs'
import { readEvents } from '../server/runtime/store.mjs'
import { createSupervisor } from '../server/supervisor.mjs'
import { turnBarrier } from './fakes/harness-module.mjs'
import { engineFixture, scriptFor } from './fakes/fixture.mjs'

export const name = 'module locks — an empty or cut-off lock or run record is named with its path and run, refuses only its own module, and spends no start'

/*
 * What a host outage leaves of a record that was not on disk yet: no bytes, or the first of them. A file damaged here
 * keeps its date, as it would then: the date decides whether the holder note beside a lock is of the same time.
 */
const DAMAGE = { empty: () => '', truncated: (text) => text.slice(0, Math.floor(text.length / 2)) }
const P = 'devpanel-project'
const POOL = 'framework-project'
const PLAYBOOK = 'implementation'
const NL = String.fromCharCode(10)
const HARNESS_MODULE = path.join(process.cwd(), 'test', 'fakes', 'harness-module.mjs')
const ENV = ['DEVPANEL_PROJECTS_DIR', 'DEVPANEL_FAKE_CONTROL', 'DEVPANEL_MODULE_LOCKS_DIR', 'DEVPANEL_CONFIG_ROOT', 'DEVPANEL_HARNESS_DIR', 'DEVPANEL_SUPERVISOR_DIR']

const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const names = async (dir) => (await fs.readdir(dir).catch(() => [])).sort()
const until = async (test, what) => { const end = Date.now() + 20000; while (!await test()) { if (Date.now() > end) throw Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)) } }

/** Damage a record as `kind`, its date kept; the answer puts the record back. */
async function damage (file, kind) {
  const [text, stat] = [await fs.readFile(file, 'utf8'), await fs.stat(file)]
  const write = async (data) => { await fs.writeFile(file, data); await fs.utimes(file, stat.atimeMs / 1000, stat.mtimeMs / 1000) }
  await write(DAMAGE[kind](text))
  return () => write(text)
}

/** The lock file of a module, found by what it says: its name is a hash. */
async function lockOf (module, directory) {
  for (const n of await names(directory)) if (n.endsWith('.lock') && (await json(path.join(directory, n)).catch(() => null))?.module === module) return path.join(directory, n)
  throw new Error(`no lock of ${module}`)
}
const noteBeside = (lock) => path.join(path.dirname(lock), 'holders', `${path.basename(lock, '.lock')}.json`)

export default async function (t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-module-locks-unreadable-')))
  const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  process.env.DEVPANEL_MODULE_LOCKS_DIR = path.join(root, 'locks')
  try {
    await onFiles(t, root)
    await onDisk(t, root)
    await throughTheSupervisor(t, root)
    await waiting(t)
  } finally {
    delete globalThis.devpanelUnreadableInvoke
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    await fs.rm(root, { recursive: true, force: true })
  }
}

/** The lock files themselves: take, read, release and whose a broken one was. */
async function onFiles (t, root) {
  const dir = path.join(root, 'files')
  const directory = poolDirectory(POOL, dir)
  const take = (runId, modules) => takeModules({ pool: POOL, modules, runId, project: 'instance-a-project', issueId: `issue-${runId}`, issuePath: null, dir })

  for (const kind of Object.keys(DAMAGE)) {
    t.section(`${kind}: the pool still reads, and a broken lock is never taken over, however old`)
    const held = [...(await take('run-a', ['@c/broken'])).held, ...(await take('run-b', ['@c/whole'])).held]
    const file = await lockOf('@c/broken', directory)
    const restore = await damage(file, kind)
    const old = Date.now() / 1000 - 7200
    await fs.utimes(file, old, old)
    const locks = await readPoolLocks(POOL, { dir })
    t.eq('both locks are listed, the broken one as such, with its module, run and file', locks.map((l) => [l.module, l.runId, l.state, l.unreadable?.file ?? null]), [['@c/broken', 'run-a', 'unreadable', file], ['@c/whole', 'run-b', 'held', null]])
    t.eq('and what is wrong with it', [locks[0].unreadable.error, locks[0].unreadable.code], [kind === 'empty' ? 'it is empty' : 'it is cut off or is not JSON', 'MODULE_LOCK_UNREADABLE'])
    const bytes = await fs.readFile(file, 'utf8')
    const refused = await take('run-c', ['@a/first', '@c/broken'])
    t.eq('two hours old, it still refuses the module, naming run and file', [refused.held, refused.conflicts.map((c) => [c.module, c.runId, c.unreadable?.file])], [[], [['@c/broken', 'run-a', file]]])
    t.eq('its bytes are untouched and the module taken before it was given back', [await fs.readFile(file, 'utf8') === bytes, (await readPoolLocks(POOL, { dir })).map((l) => l.module)], [true, ['@c/broken', '@c/whole']])
    t.eq('its own run\'s release leaves it, and its note, for a person', [await releaseModules({ pool: POOL, held: held.slice(0, 1), dir }), await names(path.join(directory, 'holders')).then((n) => n.includes(path.basename(noteBeside(file))))], [0, true])
    await restore()
    // An owner on another host cannot be proved alive or dead; its run's broken record is named all the same.
    const issuePath = path.join(root, `away-${kind}`)
    const record = path.join(issuePath, 'runs', 'run-b', 'run.json')
    await fs.mkdir(path.dirname(record), { recursive: true })
    await fs.writeFile(record, JSON.stringify({ runId: 'run-b', status: 'running' }))
    await damage(record, kind)
    const foreign = await lockOf('@c/whole', directory)
    const text = await fs.readFile(foreign, 'utf8')
    const lock = JSON.parse(text)
    await fs.writeFile(foreign, JSON.stringify({ ...lock, issuePath, owner: { ...lock.owner, host: 'another-host.invalid' } }))
    const unknown = (await readPoolLocks(POOL, { dir })).find((l) => l.module === '@c/whole')
    const denied = (await take('run-c', ['@c/whole'])).conflicts[0]
    t.eq('a lock of an unknown owner names its run record that cannot be read, listed and refused', [unknown.state, unknown.unreadable?.file, denied.liveness, denied.unreadable?.file], ['unknown', record, 'unknown', record])
    await fs.writeFile(foreign, text)
    t.eq('put back, both are released, notes and all', [await releaseModules({ pool: POOL, held, dir }), await names(path.join(directory, 'holders'))], [2, []])
  }

  t.section('a release removes no holder note but its own')
  {
    const { held } = await take('run-a', ['@c/noted'])
    const note = noteBeside(await lockOf('@c/noted', directory))
    await fs.writeFile(note, JSON.stringify({ module: '@c/noted', token: 'another', runId: 'run-b' }))
    t.eq('the lock goes, the other run\'s note stays', [await releaseModules({ pool: POOL, held, dir }), (await json(note)).runId], [1, 'run-b'])
    await fs.rm(note)
  }

  t.section('without a note of its own time, the run records say who may have held it, and how surely')
  {
    await take('run-old', ['@c/x'])
    const file = await lockOf('@c/x', directory)
    await damage(file, 'empty')
    const past = Date.now() / 1000 - 3600
    await fs.utimes(noteBeside(file), past, past)
    const [lock] = await readPoolLocks(POOL, { dir })
    const at = (runId, moduleLocks, more = {}) => ({ project: P, issueId: `issue-${runId}`, run: { runId, startedAt: '2026-01-02T00:00:00Z', moduleLocks, ...more } })
    const read = (...records) => identifyHolder(lock, records)
    const basis = (l) => l.candidates.map((c) => [c.runId, c.basis, c.evidence])
    t.eq('a note older than the lock alone names its run only as possible', [read().runId, read().basis, basis(read())], ['run-old', 'possible', [['run-old', 'possible', 'old holder note']]])
    const both = read(at('run-owes', { held: [], owed: ['@c/x'] }), at('run-wants', { held: [] }, { revisions: [{ moduleLocks: { pending: ['@c/x'] } }] }))
    t.eq('runs that owe or want the module stand beside it, none of them named as the holder', [both.runId, basis(both).sort()], [null, [['run-old', 'possible', 'old holder note'], ['run-owes', 'possible', 'owed'], ['run-wants', 'possible', 'pending']]])
    const said = lockRefusal([both]).message
    t.ok('and the refusal says "possibly" of them', /counts as locked by possibly run run-old .*run-owes/.test(said), said)
    const sure = read(at('run-has', { held: [{ module: '@c/x', token: 'x' }] }), at('run-owes', { held: [], owed: ['@c/x'] }))
    t.eq('a run whose record holds it is named', [sure.runId, sure.basis, basis(sure)[0]], ['run-has', 'held', ['run-has', 'held', 'held']])
    t.ok('without "possibly", which stays on the others', /locked by run run-has of [^,]*, or possibly run run-old/.test(lockRefusal([sure]).message), lockRefusal([sure]).message)

    await fs.rm(noteBeside(file))
    const [unnoted] = await readPoolLocks(POOL, { dir })
    const earlier = Array.from({ length: 5 }, (_, n) => at(`run-${n}`, { held: [], released: { modules: ['@c/x'], at: '2026-01-02T01:00:00Z' } }, { startedAt: `2026-01-0${n + 1}T00:00:00Z` }))
    const past5 = { ...identifyHolder(unnoted, earlier), module: '@c/x' }
    const listed = lockRefusal([past5])
    t.eq('runs that released it before are earlier holders, all of them in the detail', [past5.runId, listed.holders[0].candidates.map((c) => [c.runId, c.basis])], [null, [4, 3, 2, 1, 0].map((n) => [`run-${n}`, 'earlier'])])
    t.ok('the message names the latest three and counts the rest', /not identified \(earlier holders: run run-4 .*run run-3 .*run run-2 .* and 2 more\)/.test(listed.message) && !/run-1 /.test(listed.message), listed.message)
    await fs.rm(file)
  }
}

/** What is flushed, and in which order, before a lock or record counts. */
async function onDisk (t, root) {
  t.section('a lock, a wait and a reservation are on disk before they count')
  const dir = path.join(root, 'flushed')
  const directory = poolDirectory(POOL, dir)
  let events = []
  let fault = null
  const io = { ...fs,
    async open (file, flags, mode) {
      const handle = await fs.open(file, flags, mode)
      const what = flags === 'wx' ? `file ${path.dirname(file)}` : `dir ${file}`
      return { writeFile: (data) => handle.writeFile(data), close: () => handle.close(),
        async sync () { events.push(what); if (fault?.(what)) throw new Error('sync failed'); await handle.sync() } }
    },
    async link (from, to) { events.push('link'); await fs.link(from, to) },
    async rename (from, to) { events.push('rename'); await fs.rename(from, to) }
  }
  const { writeAtomic, writeExclusive } = persistence(io)
  const disk = { writeExclusive, writeJson: (file, value, options) => writeAtomic(file, JSON.stringify(value, null, 2) + NL, options) }
  const take = () => takeModules({ pool: POOL, modules: ['@c/x'], runId: 'run-a', project: P, issueId: 'a', issuePath: null, dir, disk })

  const { held } = await take()
  const link = events.indexOf('link')
  t.ok('the new pool folder and the one that names it are flushed before the lock is published', [directory, dir].every((d) => events.indexOf(`dir ${d}`) >= 0 && events.indexOf(`dir ${d}`) < link), events.join(', '))
  t.eq('the lock\'s bytes right before its name appears, the folder right after', events.slice(link - 1, link + 2), [`file ${directory}`, 'link', `dir ${directory}`])
  await releaseModules({ pool: POOL, held, dir })

  events = []
  fault = (what) => what === `dir ${directory}` && events.includes('link')
  const failed = await take().catch((error) => error)
  fault = null
  t.eq('a folder that cannot be flushed fails the take and leaves no lock', [failed.message, (await names(directory)).filter((n) => n.includes('.lock'))], ['sync failed', []])

  for (const [what, folder, write] of [
    ['wait', 'waits', () => writeWait(POOL, { runId: 'run-a', startedAt: '2026-01-01T00:00:00Z', wants: ['@c/x'], holders: [] }, { dir, disk })],
    ['reservation', 'reservations', () => reserveModules({ runId: 'run-a', moduleLocks: { pool: POOL, owed: ['@c/x'] } }, { issuePath: root, decision: 'answer', dir, disk })]
  ]) {
    events = []
    await write()
    t.eq(`a ${what} is flushed, then put in place, then its folder`, events.slice(-3), [`file ${path.join(directory, folder)}`, 'rename', `dir ${path.join(directory, folder)}`])
  }
}

/** The run supervisor and the top-level supervisor's service over real runs: preview, readiness, start and start_run. */
async function throughTheSupervisor (t, root) {
  const f = await engineFixture()
  const control = path.join(root, 'control.json')
  const turns = turnBarrier(control)
  let supervisor = null
  let service = null
  try {
    await fs.mkdir(path.join(f.configRoot, 'projects'), { recursive: true })
    await fs.writeFile(path.join(f.configRoot, 'projects', `${POOL}.yaml`), YAML.stringify({ id: POOL, workspace: { base: 'head' } }))
    await fs.writeFile(path.join(f.configRoot, 'projects', `${P}.yaml`), YAML.stringify({ id: P, framework: POOL }))
    const projectsDir = path.join(root, 'projects')
    await fs.mkdir(projectsDir)
    await fs.symlink(f.projectPath, path.join(projectsDir, P))
    await fs.writeFile(control, JSON.stringify({ ledger: path.join(root, 'ledger.jsonl') }))
    await fs.writeFile(path.join(f.configRoot, 'harness', 'fake.mjs'), `export * from ${JSON.stringify(HARNESS_MODULE)}` + NL)
    process.env.DEVPANEL_PROJECTS_DIR = projectsDir
    process.env.DEVPANEL_FAKE_CONTROL = control
    supervisor = createSupervisor({ issues: f.issues, harnessDir: path.join(f.configRoot, 'harness'), projectsDir, configRoot: f.configRoot })

    const directory = poolDirectory(POOL)
    const sized = async (title, modules) => {
      const issue = await f.issues.createIssue(P, { name: title })
      const file = path.join(issue.path, 'issue.json')
      await fs.writeFile(file, JSON.stringify({ ...await json(file), sizing: { affectedModules: modules } }, null, 2) + NL)
      return issue
    }
    const start = (issue) => supervisor.start({ project: P, issueId: issue.id, playbookId: PLAYBOOK, configRoot: f.configRoot }).catch((e) => e)
    const recordFile = (issue, runId) => path.join(issue.path, 'runs', runId, 'run.json')
    const runsOf = (issue) => names(path.join(issue.path, 'runs'))
    const listing = async (issue) => (await supervisor.moduleLockReading({ project: P, issueId: issue.id })).conflicts

    const sharing = await sized('Shares the module', ['@c/x'])

    t.section('one broken lock refuses its own module\'s start and no other')
    turns.hold()
    const holder = await sized('Holds the module', ['@c/x', 'own-modules/a'])
    const one = await start(holder)
    t.ok('a run holds the module', Boolean(one.runId), one.message)
    await until(() => turns.waiting >= 1, 'the turn to be held')
    const lock = await lockOf('@c/x', directory)
    for (const kind of Object.keys(DAMAGE)) {
      const restore = await damage(lock, kind)
      const before = await names(directory)
      const refused = await start(sharing)
      t.eq(`${kind}: 409 with a code of its own, an operator to clear it, nothing started`, [refused.status, refused.code, refused.resolvableBy, refused.started, refused.retryable], [409, 'MODULE_LOCK_UNREADABLE', 'operator', false, true])
      t.ok(`${kind}: the message names the file and the run, not a parse error`, refused.message.includes(lock) && refused.message.includes(one.runId) && !/JSON at position|Unexpected end/.test(refused.message), refused.message)
      t.eq(`${kind}: no run folder, no lock left by the refused start`, [await runsOf(sharing), await names(directory)], [[], before])
      const free = await start(await sized(`Works elsewhere, ${kind}`, [`own-modules/${kind}`]))
      t.ok(`${kind}: an issue of another module starts`, Boolean(free.runId), free.message)
      await restore()

      const record = recordFile(holder, one.runId)
      const restoreRun = await damage(record, kind)
      const kept = await start(sharing)
      t.eq(`${kind} run record of the holder: the lock still stands, naming the run and that file`, [kept.code, kept.holders?.map((h) => [h.module, h.runId, h.state, h.unreadable?.file])], ['MODULE_LOCK_UNREADABLE', [['@c/x', one.runId, 'held', record]]])
      await restoreRun()
    }

    t.section('the run stays named by the note through its end, a refused recovery, a continuation and its deletion')
    await damage(lock, 'empty')
    turns.release()
    await supervisor.settle()
    const resume = (issue, runId) => supervisor.resolveIntegrity({ project: P, issueId: issue.id, runId, disposition: 'accept-partial', expectedStateHash: 'inspected', reason: 'continue', actor: 'operator' }).catch((e) => e)
    const owe = async (issue, runId) => { const file = recordFile(issue, runId); const run = await json(file); await oweEnded(run); await fs.writeFile(file, JSON.stringify(run, null, 2) + NL) }
    t.eq('the run has ended and the broken lock names it', (await listing(sharing)).map((c) => [c.module, c.runId, c.state]), [['@c/x', one.runId, 'unreadable']])
    const recovery = await resume(holder, one.runId)
    const released = (await json(recordFile(holder, one.runId))).moduleLocks.released
    t.eq('its own recovery is refused for the file, and the record says so', [recovery.code, released.reason, released.holders.map((h) => [h.runId, h.unreadable?.file, h.unreadable?.code])], ['MODULE_LOCK_UNREADABLE', 'reclaim-refused', [[one.runId, lock, 'MODULE_LOCK_UNREADABLE']]])
    await owe(holder, one.runId)
    t.eq('still named once the set is only owed', (await listing(sharing))[0]?.runId, one.runId)
    await supervisor.deleteRun({ project: P, issueId: holder.id, runId: one.runId })
    t.eq('and once the run is deleted', (await listing(sharing))[0]?.runId, one.runId)
    await fs.rm(noteBeside(lock))
    await fs.rm(lock)

    t.section('a lock from before the notes: the run is found in the run records')
    const past = await sized('Held it earlier', ['@c/m'])
    const earlier = await start(past)
    t.ok('an earlier run held and released the module', Boolean(earlier.runId), earlier.message)
    await supervisor.settle()
    turns.hold()
    const latest = await sized('Holds it now', ['@c/m'])
    const now = await start(latest)
    await until(() => turns.waiting >= 1, 'the turn to be held')
    const bare = await lockOf('@c/m', directory)
    await fs.rm(noteBeside(bare))
    await damage(bare, 'truncated')
    const startedAt = (await json(recordFile(latest, now.runId))).startedAt
    t.ok('its run record is not older than its lock: a start locks first', Date.parse(startedAt) >= Math.floor((await fs.stat(bare)).mtimeMs), startedAt)
    const wants = await sized('Wants it', ['@c/m'])
    const seen = async () => { const [c] = await listing(wants); return [c?.runId ?? null, ...(c?.candidates ?? []).map((x) => `${x.runId === now.runId ? 'now' : 'earlier'}: ${x.evidence}`)] }
    t.eq('live, its record holds the module; the run before it is an earlier holder', await seen(), [now.runId, 'now: held', 'earlier: earlier holder'])
    turns.release()
    await supervisor.settle()
    t.eq('ended, it released the module after the lock was written', await seen(), [now.runId, 'now: released since', 'earlier: earlier holder'])
    await resume(latest, now.runId)
    t.eq('after a refused recovery it is a possible holder, still named', await seen(), [now.runId, 'now: reclaim-refused', 'earlier: earlier holder'])
    await owe(latest, now.runId)
    t.eq('and when it owes its set', await seen(), [now.runId, 'now: owed', 'earlier: earlier holder'])
    await supervisor.deleteRun({ project: P, issueId: latest.id, runId: now.runId })
    const gone = await start(wants)
    t.ok('deleted, the run is not known, and the refusal says that with the earlier holder', gone.code === 'MODULE_LOCK_UNREADABLE' && gone.message.includes(bare) && /not identified \(earlier holders: run /.test(gone.message) && !/null|undefined/.test(gone.message), gone.message)
    await fs.rm(bare)

    // The supervisor's own model runs under an adapter of the service's; no seat uses this entry.
    const roster = path.join(f.configRoot, 'roster', 'sonnet-5-5.yaml')
    await fs.writeFile(roster, (await fs.readFile(roster, 'utf8')).replace(/^harness: .*$/m, 'harness: claude'))
    const harnessDir = path.join(root, 'supervisor-harness')
    await fs.mkdir(harnessDir)
    await fs.writeFile(path.join(harnessDir, 'claude.mjs'), 'export const invoke = (args) => globalThis.devpanelUnreadableInvoke(args)' + NL)
    let script = []
    let results = []
    globalThis.devpanelUnreadableInvoke = async (args) => {
      const { event } = JSON.parse(args.prompt)
      if (event.type === 'tool-result') results.push(event.result)
      const next = ['user', 'tool-result'].includes(event.type) ? script.shift() : null
      return { session: args.session ?? { id: 's' }, response: JSON.stringify({ message: 'ok', action: next?.(event.result) ?? null }), usage: { costUsd: 0 } }
    }
    Object.assign(process.env, { DEVPANEL_CONFIG_ROOT: f.configRoot, DEVPANEL_HARNESS_DIR: harnessDir, DEVPANEL_SUPERVISOR_DIR: path.join(root, 'top-supervisor') })
    const { topSupervisorService } = await import('../server/top-supervisor-service.mjs')
    let atStart = null   // what happens between the start gate's reading and the start itself
    const real = supervisor
    const wrapped = { ...real, start: async (args) => { await atStart?.(); return real.start(args) } }
    service = await topSupervisorService({ issues: f.issues, supervisor: wrapped, emit: () => {}, changed: () => {}, pollMs: 60_000 })
    await service.start({ model: 'sonnet-5-5', message: 'wait', limits: { maxCalls: 200, maxRuns: 20, maxConcurrent: 5, maxStartsPerIssue: 5 } })
    await service.settled()
    const ask = async (...actions) => { script = actions; results = []; await service.chat('go on'); await service.settled(); return results }
    const start_run = (issue) => ask(() => ({ type: 'preview', project: P, issueId: issue.id, playbook: PLAYBOOK }), (r) => ({ type: 'start_run', project: P, issueId: issue.id, previewId: r.previewId }))
    const readiness = async (issue) => (await ask(() => ({ type: 'readiness', project: P, issueId: issue.id, playbook: PLAYBOOK })))[0]
    const spent = () => { const s = service.get(); return [s.starts, s.launches.length, Object.keys(s.failedLaunches ?? {}).length] }
    const facts = (p) => p && [p.code, p.resolvableBy]

    const { held } = await takeModules({ pool: POOL, modules: ['@c/x'], runId: 'run-away', project: 'instance-project', issueId: 'away', issuePath: null })
    const away = await lockOf('@c/x', directory)
    const [pastRun] = await runsOf(past)
    const pastRecord = recordFile(past, pastRun)
    const elsewhere = await sized('Works on something else', ['own-modules/z'])

    for (const kind of Object.keys(DAMAGE)) {
      t.section(`${kind}: preview, readiness and start_run name the file, and no start is counted`)
      const restore = await damage(away, kind)
      const [preview, refused] = await start_run(sharing)
      const item = preview.prerequisites?.find((p) => p.kind === 'module-lock')
      t.eq('preview: the lock, its code and who clears it', [facts(item), item?.detail.includes(away), item?.detail.includes('run-away')], [['MODULE_LOCK_UNREADABLE', 'operator'], true, true])
      t.ok('start_run: refused before launch with the file, the code and who clears it', refused.error?.includes(away) && refused.code === 'MODULE_LOCK_UNREADABLE' && refused.resolvableBy === 'operator', JSON.stringify(refused))
      t.eq('no start counted, no launch reserved, no input remembered as failed, no run', [spent(), await runsOf(sharing)], [[0, 0, 0], []])
      const ready = await readiness(sharing)
      const condition = ready.configuration?.prerequisites.find((p) => p.condition === 'module-lock')
      t.eq('readiness: not ready, the same facts', [ready.configuration?.ready, facts(condition), condition?.state.includes(away)], [false, ['MODULE_LOCK_UNREADABLE', 'operator'], true])
      const other = await readiness(elsewhere)
      t.eq('an issue of another module is ready, with the broken lock on view', [other.configuration?.ready, other.moduleLocks?.held.filter((l) => l.state === 'unreadable').length], [true, 1])
      await restore()

      const restoreRun = await damage(pastRecord, kind)
      const [shown, stopped] = await start_run(past)
      const run = shown.prerequisites?.find((p) => p.kind === 'run-record')
      t.eq('a run record of the issue, in the preview', [facts(run), run?.detail.includes(pastRecord)], [['RUN_RECORD_UNREADABLE', 'operator'], true])
      t.ok('and in start_run\'s refusal', stopped.error?.includes(pastRecord) && stopped.code === 'RUN_RECORD_UNREADABLE' && stopped.resolvableBy === 'operator', JSON.stringify(stopped))
      t.eq('nothing spent and no run added', [spent(), await runsOf(past)], [[0, 0, 0], [pastRun]])
      const baseline = (await readiness(past)).prerequisites?.find((p) => p.condition === 'run-record')
      t.eq('and in readiness', [facts(baseline), baseline?.state.includes(pastRecord)], [['RUN_RECORD_UNREADABLE', 'operator'], true])
      const direct = await start(past)
      t.eq('a person\'s start is refused the same', [direct.code, direct.resolvableBy, direct.started, direct.message.includes(pastRecord)], ['RUN_RECORD_UNREADABLE', 'operator', false, true])
      await restoreRun()
    }
    await releaseModules({ pool: POOL, held })

    // A waiter's reservation stands by its live run lock, or by its record saying a shutdown interrupted it; the other file is the broken one.
    const wanting = await sized('Wants a reserved module', ['@c/r'])
    for (const [state, record, brokenFile] of [
      ['waiting', { status: 'blocked' }, 'run.json'],
      ['interrupted', { status: 'cancelled', stoppedBy: 'service-shutdown' }, '.run.lock']
    ]) {
      t.section(`a reservation known to stand (${state}) does not hide its unreadable ${brokenFile}`)
      const waiter = await sized(`Reserves it, ${state}`, ['@c/r'])
      const runId = `2026-01-01T00-00-00-000Z-${state}`
      const runFile = recordFile(waiter, runId)
      const runLock = path.join(waiter.path, '.run.lock')
      const run = { ...await json(pastRecord), ...record, runId, moduleLocks: { pool: POOL, project: P, issueId: waiter.id, held: [], waiting: null, owed: ['@c/r'] } }
      await fs.mkdir(path.dirname(runFile), { recursive: true })
      await fs.writeFile(runFile, JSON.stringify(run, null, 2))
      const owner = await currentOwner(runId)
      await fs.writeFile(runLock, JSON.stringify({ purpose: 'run', token: runId, owner: state === 'waiting' ? owner : { ...owner, pid: 999999, processStartedAt: '1' } }, null, 2))
      await reserveModules(run, { issuePath: waiter.path, decision: 'resume' })
      const file = brokenFile === 'run.json' ? runFile : runLock
      const lockItem = (p) => p.prerequisites?.find((x) => x.kind === 'module-lock')
      const [whole] = await ask(() => ({ type: 'preview', project: P, issueId: wanting.id, playbook: PLAYBOOK }))
      t.eq('both files whole: ordinary occupancy, no operator asked for', [facts(lockItem(whole)), lockItem(whole)?.holders.map((h) => [h.runId, h.state])], [[undefined, undefined], [[runId, state]]])
      for (const kind of Object.keys(DAMAGE)) {
        const restore = await damage(file, kind)
        const [preview, refused] = await start_run(wanting)
        const item = lockItem(preview)
        t.eq(`${kind}: preview names the file, its code and who clears it; the reservation still reads ${state}`, [facts(item), item?.detail.includes(file), item?.holders.map((h) => [h.runId, h.state])], [['MODULE_LOCK_UNREADABLE', 'operator'], true, [[runId, state]]])
        t.ok(`${kind}: start_run is refused with the same`, refused.error?.includes(file) && refused.code === 'MODULE_LOCK_UNREADABLE' && refused.resolvableBy === 'operator', JSON.stringify(refused))
        t.eq(`${kind}: no start counted, no launch reserved, no run`, [spent(), await runsOf(wanting)], [[0, 0, 0], []])
        const ready = await readiness(wanting)
        const condition = ready.configuration?.prerequisites.find((p) => p.condition === 'module-lock')
        t.eq(`${kind}: readiness: not ready, the same facts`, [ready.configuration?.ready, facts(condition), condition?.state.includes(file)], [false, ['MODULE_LOCK_UNREADABLE', 'operator'], true])
        const direct = await start(wanting)
        t.eq(`${kind}: a person's start is refused the same`, [direct.code, direct.started, direct.message.includes(file)], ['MODULE_LOCK_UNREADABLE', false, true])
        await restore()
      }
      await dropReservation(POOL, runId)
      await fs.rm(runLock)
    }

    t.section('a record that breaks after the gate\'s reading gives the start back; once repaired the same start goes through')
    let restoreLate = null
    atStart = async () => { restoreLate = await damage(pastRecord, 'empty') }
    const [, late] = await start_run(past)
    atStart = null
    await restoreLate()
    const launch = service.get().launches.at(-1)
    t.eq('the launch is failed, not uncertain, and its charge returned', [late.code, launch?.status, launch?.chargeReturned, ...spent()], ['RUN_RECORD_UNREADABLE', 'failed', true, 0, 1, 0])
    const [, started] = await start_run(past)
    t.eq('repaired, it starts and is counted once', [Boolean(started.runId), service.get().starts], [true, 1], JSON.stringify(started))
  } finally {
    turns.release()
    await service?.stop().catch(() => {})
    await supervisor?.settle()
    await service?.shutdown().catch(() => {})
  }
}

/** A run waiting for a module whose lock breaks: it waits, says why, and goes on once the file is back. */
async function waiting (t) {
  t.section('a waiter behind a broken lock of an unknown run keeps waiting, holds its set, and goes on after the repair')
  const pool = 'unreadable-wait-pool'
  const f = await engineFixture({ playbook: 'plan-and-implement', script: scriptFor({}) })
  const engine = await startRun({
    playbookId: f.playbookId, issue: { project: P, id: f.issue.id }, issuePath: f.issuePath, projectPath: f.projectPath, harnesses: f.harnesses,
    stepStore: f.stepStore, workspaceProvider: f.workspaceProvider, configRoot: f.configRoot, probe: f.probe, clock: f.clock, deliveryProvider: f.delivery
  })
  let holding = null
  try {
    engine.moduleLockPollMs = 5
    const other = await takeModules({ pool, modules: ['@c/a'], runId: 'run-a', project: 'instance-project', issueId: 'a', issuePath: null })
    const own = await takeModules({ pool, modules: ['@c/own'], runId: engine.runId, project: P, issueId: f.issue.id, issuePath: f.issuePath })
    const lock = await lockOf('@c/a', poolDirectory(pool))
    await fs.rm(noteBeside(lock))
    const restore = await damage(lock, 'empty')
    engine.run.moduleLocks = { pool, project: P, issueId: f.issue.id, held: own.held, waiting: null }
    engine.run.revisions = [{ fingerprint: 'sha256:unreadable-wait', moduleLocks: { pending: ['@c/a'] } }]
    holding = engine.holdRevisionModules()
    await until(() => engine.run.moduleLocks.waiting, 'the wait')
    const waits = path.join(poolDirectory(pool), 'waits', `${engine.runId}.json`)
    const polled = new Set()
    await until(async () => { f.clock.advance(1000); const w = await json(waits).catch(() => null); if (w) polled.add(w.since); return polled.size > 4 }, 'more polls')
    t.eq('it names the file and no run', engine.run.moduleLocks.waiting.holders.map((h) => [h.module, h.runId, h.unreadable?.file]), [['@c/a', null, lock]])
    const events = (await readEvents(f.issuePath, engine.runId)).events.map((e) => e.type).filter((type) => type.startsWith('module-lock'))
    t.eq('several polls are one wait, and it gives up nothing', [events, engine.run.moduleLocks.held.map((h) => h.module)], [['module-lock-wait'], ['@c/own']])
    const told = explainRun({ ...engine.run, status: 'running' })
    t.ok('a person reads which file, and that it does not end by itself', told.headline === 'Waiting for a module whose lock cannot be read' && told.detail.includes(lock) && /does not end by itself/.test(told.next) && !/null|undefined/.test(told.detail + told.next), JSON.stringify(told))
    await restore()
    await releaseModules({ pool, held: other.held })
    t.eq('repaired and released, the run takes it', [await holding, engine.run.moduleLocks.held.map((h) => h.module).sort()], [true, ['@c/a', '@c/own']])
  } finally {
    engine.cancel('test')
    await holding?.catch(() => {})
    await releaseWorkspace(engine).catch(() => {})
  }
}
