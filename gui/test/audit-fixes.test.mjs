import { probeModels, providerDetail } from '../../harness/shared.mjs'
import { resolvePlaybook } from '../server/config/load.mjs'
import { auditorPreflight, allowsAuditorFallback, fallbackCandidates } from '../server/runtime/model-fallback.mjs'
import { failureSignatures, observationKey, changedProofInputs, requiredFor } from '../server/runtime/module-proof.mjs'
import { failurePattern, nextStreak } from '../server/runtime/repeated-checks.mjs'
import { gateReason, gatingResult, inconclusiveBase } from '../server/runtime/baseline-failures.mjs'
import { selectTargeted } from '../server/runtime/targeted-tier.mjs'
import { CONFIG_ROOT, fakeProbe, asVerified } from './helpers.mjs'

export default async function (t) {
  const failed = { command: 'self-1', test: 'a/save', module: 'modules/a', error: 'expected 4, got 2' }
  const signatures = row => failureSignatures([row], [failed])
  const original = signatures(failed)
  t.ok('stable diagnostic has a signature', original?.[0]?.length === 64)
  t.ok('same name and another assertion differs', signatures({ ...failed, error: 'expected 5' })[0] !== original[0])
  for (const change of [{ error: 'timeout after 5s' }, { error: null }, { skipped: true }, { module: 'modules/b' }, { reused: true }]) {
    t.eq('no proof for ' + JSON.stringify(change), signatures({ ...failed, ...change }), null)
  }
  t.eq('ambiguous repeat', failureSignatures([failed, failed], [failed]), null)
  t.eq('unaccounted failure', failureSignatures([failed, { ...failed, test: 'b' }], [failed]), null)
  t.ok('different threads are distinct failures', signatures({ ...failed, thread: 'other' })[0] !== original[0])
  const guard = { ...failed, treeWide: true, error: '1 invalid file:' }
  const reported = text => failureSignatures([guard], [guard], text)
  const group = 'FAIL a/save — 1 invalid file: (20ms)\n    code/a'
  t.ok('a multiline failure is usable', reported(group)?.[0]?.length === 64)
  t.eq('only the timing may change', reported(group.replace('20ms', '120ms')), reported(group))
  t.ok('same total with another file blocks', reported(group.replace('code/a', 'code/b'))[0] !== reported(group)[0])
  t.eq('a heading alone is incomplete', reported(group.split('\n')[0]), null)
  t.eq('missing assertion output', reported(''), null)
  t.eq('inconsistent heading', reported(group.replace('1 invalid', '2 invalid')), null)
  t.eq('extra timeout in detail', reported(group + '\n    ETIMEDOUT'), null)
  t.eq('repeated failure block', reported(group + '\n' + group), null)
  t.eq('a failure missing in JSON', reported(group + '\nFAIL b/other — bad'), null)
  const worker = { ...guard, thread: 'worker' }
  const admin = { ...guard, thread: 'admin' }
  const otherGroup = group.replace('code/a', 'code/b')
  const both = group + '\n' + otherGroup
  const threads = (rows, log = both) => failureSignatures(rows, [guard], log)
  const together = threads([worker, admin])
  t.ok('a failure on two named threads has a signature', together?.[0]?.length === 64)
  t.eq('independent thread order', threads([admin, worker], otherGroup + '\n' + group), together)
  t.ok('details are bound to each thread', threads([admin, worker])[0] !== together[0])
  t.ok('a missing thread changes the signature', threads([worker], group)[0] !== together[0])
  t.ok('a different thread changes the signature', threads([worker, { ...admin, thread: 'web' }])[0] !== together[0])
  const passing = { ...admin, error: null }
  const mixed = threads([worker, passing], group)
  t.ok('a fresh pass is bound alongside the failing thread', mixed && mixed[0] !== together[0] && mixed[0] !== threads([worker], group)[0])
  for (const [label, rows, log] of [
    ['duplicate thread', [worker, worker]], ['unknown second thread', [worker, guard]], ['empty thread', [worker, { ...admin, thread: '' }]],
    ['incomplete diagnostics', [worker, admin], group], ['skipped thread', [worker, { ...passing, skipped: true }], group],
    ['other module', [worker, { ...admin, module: 'modules/b' }]], ['extra blocks', [worker, passing]],
    ['transient detail on one thread', [worker, admin], both + '\n    ETIMEDOUT']
  ]) t.eq(label + ' gives no proof', threads(rows, log), null)
  const observation = { result: 'failed', signatures: original, treeIdentity: 'tree' }
  const proof = { version: 2, revision: 'r', baseCommit: 'base', signatures: original, key: observationKey([failed], original),
    command: failed.command, required: [failed.command], candidate: { ...observation, revision: 'r', dir: 'checks/2' },
    base: { ...observation, baseCommit: 'base', baseFingerprint: 'fp', baseMatchesSnapshot: true, dir: 'checks/3' }, state: 'inherited' }
  const check = { tier: 'modules', revision: 'r', dir: 'checks/1', result: 'failed', treeIdentity: 'tree',
    materialization: { verified: true, afterCommands: { modified: 0, deleted: 0, reappeared: 0 } },
    commands: [{ id: 'self-1', passed: false, exitCode: 1 }], modules: { proof, inheritedFailures: [failed] } }
  const onBase = { workspace: { baseCommit: 'base' } }
  t.eq('only the proven base can pass', gatingResult(check, onBase), 'passed')
  const withCollector = (fields = {}) => ({ ...check, commands: [...check.commands,
    { id: 'collect-instance-memory', required: false, passed: false, exitCode: 1, ...fields }] })
  t.eq('an ordinary optional collector failure does not invalidate proof', gatingResult(withCollector(), onBase), 'passed')
  for (const detail of [{ required: true }, { required: undefined }, { timedOut: true }, { signal: 'SIGTERM' }, { unavailable: true },
    { exitCode: null }, { exitCode: 255 }, { exitCode: 124 }, { error: 'could not start' }, { id: 'self-1' }]) {
    t.eq('a required or interrupted command still blocks ' + JSON.stringify(detail), gatingResult(withCollector(detail), onBase), 'failed')
  }
  const interrupted = { ...check, modules: { selftestFailures: [failed], proof: { ...proof, state: 'unproven', base: { result: 'unavailable' } } } }
  t.eq('an unavailable base keeps delivery blocked', gatingResult(interrupted, onBase), 'failed')
  t.ok('older unavailable observations are inconclusive too', inconclusiveBase(interrupted, onBase) && gateReason(interrupted, onBase).includes('could not be checked'))
  const pattern = c => failurePattern({ runDir: 'unused', target: { modules: { test: { id: 'self' } } }, check: c, baseCommit: 'base' })
  t.eq('the original signature cannot count after a lost comparison', await pattern(interrupted), null)
  const previous = { key: 'saved', revisions: ['one', 'two'], drives: ['checks/a', 'checks/b'] }
  t.eq('a stale saved pattern cannot extend a streak', nextStreak(previous, { ...interrupted, failurePattern: previous }, 'third'), null)
  t.eq('replay of inconclusive history breaks the streak', nextStreak(previous, { result: 'failed', inconclusive: true, dir: 'c', failurePattern: previous }, 'third'), null)
  for (const change of [{ error: 'failed hook' }, { subscribers: [{ gating: 'failed' }] }]) {
    t.eq('independent blocker is retained ' + JSON.stringify(change), inconclusiveBase({ ...interrupted, ...change }, onBase), false)
  }
  for (const [part, text] of [[{ reset: { passed: false } }, 'removed'], [{ candidate: { result: 'unavailable' } }, 'again'],
    [{ reason: 'stage-base-changed' }, 'stage base'], [{ reason: 'memory-pressure' }, 'memory pressure']]) {
    const c = { ...check, modules: { selftestFailures: [failed], proof: { ...proof, state: 'unproven', ...part } } }
    t.ok('interrupted proof ' + text, inconclusiveBase(c, onBase) && gateReason(c, onBase).includes(text))
  }
  const different = { ...check, modules: { selftestFailures: [failed], proof: { ...proof, state: 'unproven', base: { result: 'passed' } } } }
  t.ok('a completed clean base still identifies a repairable regression', !inconclusiveBase(different, onBase) && (await pattern(different))?.key)
  const instanced = structuredClone(check)
  instanced.stageInstance = { name: 'one', baseIdentity: 'base-one' }
  const evidence = instanced.modules.proof
  evidence.reset = { name: 'one', passed: true }
  evidence.base.fresh = true
  evidence.base.stageBase = evidence.candidate.stageBase = 'base-one'
  t.eq('all three checks on the same stage base', gatingResult(instanced, onBase), 'passed')
  evidence.base.stageBase = 'base-two'
  t.eq('stage changed before the base', gatingResult(instanced, onBase), 'failed')
  evidence.base.stageBase = 'base-one'
  instanced.stageInstance.baseChanged = true
  t.eq('stage changed in flight', gatingResult(instanced, onBase), 'failed')
  t.eq('changed base blocks', gatingResult(check, { workspace: { baseCommit: 'new' } }), 'failed')
  t.eq('missing proof on raw green blocks', gatingResult({ ...check, result: 'passed' }, {}), 'failed')
  t.eq('subscriber failure still blocks', gatingResult({ ...check, subscribers: [{ gating: 'unavailable' }] }, onBase), 'failed')
  t.eq('failed hook still blocks', gatingResult({ ...check, error: 'unreadable hook' }, onBase), 'failed')

  for (const [label, change] of [
    ['wrong revision', c => { c.revision = 'other' }],
    ['wrong command', c => { c.commands[0].id = 'browser-1' }],
    ['missing required command', c => { c.modules.proof.required.push('lint') }],
    ['malformed command', c => { c.commands.push(null) }],
    ['missing command result', c => { delete c.commands[0].passed }],
    ['base checkout changed', c => { c.modules.proof.base.baseMatchesSnapshot = false }],
    ['no snapshot evidence', c => { delete c.modules.proof.base.baseMatchesSnapshot }],
    ['older first-line-only proof', c => { c.modules.proof.version = 1 }],
    ['another failure', c => { c.commands.push({ id: 'browser-1', passed: false, exitCode: 1 }) }],
    ['unavailable proof', c => { c.modules.proof.base.result = 'unavailable' }],
    ['copied proof directory', c => { c.modules.proof.base.dir = c.modules.proof.candidate.dir }],
    ['unbound failure', c => { c.modules.inheritedFailures[0].test = 'a/different' }],
    ['unverified materialization', c => { delete c.materialization.afterCommands }],
    ['unexplained failure', c => { c.stored = { answer: { unaccounted: true } } }],
    ['candidate state on base', c => { c.stageInstance = { name: 'held' } }],
    ['mismatched tree', c => { c.modules.proof.candidate.treeIdentity = 'other' }]
  ]) {
    const changed = structuredClone(check)
    change(changed)
    t.eq(label + ' still blocks', gatingResult(changed, onBase), 'failed')
  }
  const template = { modules: { targeted: { test: 'named {{tests}}' }, test: { run: 'self {{filters}}' } } }
  for (const file of ['self', 'named', 'modules/a/selftest@worker/save.mjs', 'modules/a/tests/save.js']) {
    t.ok('changed proof input blocks ' + file, changedProofInputs([{ status: 'modified', path: file }], template, [failed]))
  }
  const fresh = { stageInstance: { fresh: true } }
  const required = requiredFor({ commands: [{ id: 'load' }, { id: 'restart' }, { id: 'self-1' }], finallyCommands: [{ id: 'collect' }],
    stageInstance: { ids: { load: 'load', restart: 'restart' }, create: { id: 'create' }, start: { id: 'start' } } }, fresh)
  t.eq('a fresh instance must create and start, then run its finalizers', required, ['create', 'start', 'self-1', 'collect'])

  const run = { revisions: [{ fingerprint: 'old' }, { fingerprint: 'new', affectedModules: { modules: ['modules/a'] } }],
    checkHistory: [{ revision: 'old', tier: 'modules', gating: 'failed', namedFailures: [failed, { test: 'b/save', module: 'modules/b' }] },
      { revision: 'second', tier: 'targeted', gating: 'failed', namedFailures: [{ test: 'a/latest' }] }] }
  const selection = maxTests => selectTargeted({ target: { modules: { targeted: { test: 'run {{tests}}', maxTests } } }, run, revision: 'new' })
  t.eq('recent failures limited to related modules', selection(2).tests, ['a/latest', 'a/save'])
  t.eq('latest failures retain priority', selection(1).tests, ['a/latest'])

  const result = { modelAccess: {}, authentication: {} }
  const messages = { quota: 'quota exceeded', 'rate-limit': 'too many requests', unavailable: 'service unavailable', denied: 'model access denied' }
  await probeModels(result, { models: Object.keys(messages), invoke: async ({ model }) => {
    throw Object.assign(new Error(messages[model]), { stderr: '' })
  } })
  for (const [status, detail] of Object.entries(messages)) t.eq(status, result.modelAccess[status], { status, detail })
  t.ok('redacts diagnostics', !providerDetail('Bearer private-token api_key=private-key sk-private').includes('private'))

  const snapshot = asVerified((await resolvePlaybook('implementation', { root: CONFIG_ROOT })).resolved)
  const role = 'auditor-1'
  const originalSeat = snapshot.participants[role]
  snapshot.participants = { [role]: originalSeat }
  const backup = { id: 'alternate', harness: 'codex', model: 'alt', verification: { status: 'verified' } }
  const reservation = { clock: { iso: () => 'now' }, resolution: { resolved: snapshot }, run: { participants: { [role]: {} } } }
  const probe = async (id, opts) => fakeProbe(opts.models.includes('alt') ? {} : { modelAccess: { status: 'quota' } })(id, opts)
  const attempt = (held = null) => auditorPreflight({ reservation, harnesses: { codex: { invoke () {} } }, availability: { check: async id => id === held },
    loadModels: async () => [backup], options: { probe, root: CONFIG_ROOT } })
  const credentials = { modelAccess: {}, authentication: {} }
  await probeModels(credentials, { models: ['m'], invoke: async () => { throw new Error('invalid credential') } })
  t.eq('authentication failure remains distinct', [credentials.authentication.status, credentials.modelAccess.m.status], ['invalid', 'unknown'])
  t.eq('no implicit replacement', (await attempt()).launchReady, false)
  snapshot.fallbackModels = [backup.id]
  const occupied = { ...originalSeat.model, id: 'also-used', wire: 'alt' }
  t.eq('wire alias of another seat rejected', await fallbackCandidates({ models: [backup], current: originalSeat.model, excluded: [occupied] }), [])
  t.eq('different roster bytes rejected', await fallbackCandidates({ models: [{ ...backup, hash: 'changed' }], current: originalSeat.model, hashes: { alternate: 'old' } }), [])
  t.eq('explicit model selection is final', allowsAuditorFallback({ ...snapshot, runOptions: { participants: { [role]: { model: originalSeat.model.id } } } }, role), false)
  t.eq('author cannot be replaced by auditor fallback', allowsAuditorFallback({ ...snapshot, participants: { implementer: originalSeat } }, 'implementer'), false)
  t.eq('a writing auditor cannot be substituted', allowsAuditorFallback({ ...snapshot, participants: { [role]: { ...originalSeat, writesCode: true } } }, role), false)
  const refused = await auditorPreflight({ reservation, harnesses: { codex: { invoke () {} } }, availability: { check: async () => null },
    loadModels: async () => { throw Error('auth must not look for alternates') }, options: { root: CONFIG_ROOT, probe: fakeProbe({ authentication: { status: 'invalid' } }) } })
  t.eq('credential problem is never treated as quota', [refused.launchReady, reservation.run.modelOverrides], [false, undefined])
  t.eq('an alternate on hold cannot be used', (await attempt(backup.id)).launchReady, false)
  const retried = await attempt()
  t.ok('explicit replacement passes a new preflight', retried.launchReady, JSON.stringify(retried.failures))
  t.eq('seat count and immutable configuration preserved', [Object.keys(reservation.run.participants), reservation.run.participants[role].model, snapshot.participants[role].model.id], [[role], backup.id, originalSeat.model.id])
  reservation.run = { participants: { [role]: {} } }
  t.eq('an existing hold selects the approved alternate before probing', [(await attempt(originalSeat.model.id)).launchReady, reservation.run.auditorFallbacks?.[0]?.reason], [true, 'held'])
}
