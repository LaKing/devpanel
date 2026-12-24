import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { engineFixture, scriptFor, blocking, cleanupFixtures } from './fakes/fixture.mjs'
import { startRun, releaseWorkspace } from '../server/runtime/launch.mjs'
import { resolvePlaybook } from '../server/config/load.mjs'
import { attemptTiming } from '../server/runtime/check-timings.mjs'
import { EngineClosureEvidence } from '../server/runtime/engine/closure-evidence.mjs'
import { EngineDriveGuards } from '../server/runtime/engine/drive-guards.mjs'
import { gatingResult, requirementMet } from '../server/runtime/baseline-failures.mjs'
import { awaitsModulesDrive } from '../server/runtime/targeted-tier.mjs'
import { baseRefutes, interruptedModuleProof } from '../server/runtime/module-proof.mjs'
import { checksOnlyBlock, refreshChecksUnavailable } from '../server/runtime/run-control.mjs'
import { explainRun } from '../server/runtime/run-explanation.mjs'

export const name = 'targeted tier and tree-wide tests — a repair whose only targeted failure may be the base\'s own gets its one modules drive instead of author rounds; a comparison that never reached the tests stops the loop'

const fence = (o) => '```json\n' + JSON.stringify(o) + '\n```'
const revision = (p) => (p.match(/Current revision: (sha256:[a-f0-9]{64})/) ?? [])[1] ?? null
const P = 'devpanel-project'
const GUARD = 'guards/tree'

/*
 * The tester of a local modules tier. The author's token in @c/a/x.mjs decides: `own` in it breaks unit/one,
 * `wide` breaks the tree-wide guard in a way the base does not have. Without a token (the base) unit/one passes.
 * The guard fails everywhere unless `<dir>/clean-base` exists. As the framework's tester does, only a drive of
 * modules marks the guard as tree-wide, and each failure is printed with its details before the report.
 */
async function tools (dir) {
  const selftest = path.join(dir, 'selftest')
  await fs.writeFile(selftest, `#!/bin/sh
tok=$(cat @c/a/x.mjs 2>/dev/null)
rows=; code=0; mark=
if [ "$1" = "@c/a" ]; then set -- unit/one ${GUARD}; mark=',"treeWide":true'; fi
for test in "$@"; do
  error=
  case "$test:$tok" in unit/one:*own*) error='own code broken' ;; esac
  if [ "$test" = ${GUARD} ]; then
    if [ -n "$mark" ]; then case "$tok" in *unselect*) continue ;; *moved*) rows="$rows,{\\"test\\":\\"$test\\",\\"module\\":\\"@c/guards\\",\\"thread\\":\\"admin\\"$mark}"; continue ;; *unrun*) rows="$rows,{\\"test\\":\\"$test\\",\\"module\\":\\"@c/guards\\",\\"thread\\":\\"worker\\",\\"skipped\\":true,\\"reason\\":\\"needs a camera\\"$mark}"; continue ;; esac; fi
    if [ ! -f '${dir}/clean-base' ]; then error='old files break the rule'; fi
    case "$tok" in *wide*) error='a new file breaks the rule' ;; esac
    module=@c/guards; extra=$mark
  else module=@c/a; extra=; fi
  if [ -n "$error" ]; then
    echo "FAIL $test — $error (5ms)"; echo "    details of $test"; code=1
    rows="$rows,{\\"test\\":\\"$test\\",\\"module\\":\\"$module\\",\\"thread\\":\\"worker\\",\\"error\\":\\"$error\\"$extra}"
  else rows="$rows,{\\"test\\":\\"$test\\",\\"module\\":\\"$module\\",\\"thread\\":\\"worker\\"$extra}"; fi
done
echo "== runtime/selftest.report"
echo "[\${rows#,}]"
exit $code
`, { mode: 0o755 })
  // Each call is counted; the one named in \`fail-restart\` fails, as a restart does whose instance cannot be entered.
  await fs.writeFile(path.join(dir, 'restart'), `#!/bin/sh\necho x >> '${dir}/restarts'\nn=$(wc -l < '${dir}/restarts' | tr -d ' ')\nif [ "$(cat '${dir}/fail-restart' 2>/dev/null)" = "$n" ]; then echo 'nsenter: cannot open /proc/7/ns/net' >&2; exit 1; fi\n`, { mode: 0o755 })
  await fs.writeFile(path.join(dir, 'ok'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return { kind: 'local', retryFailed: 0, modules: {
    collections: ['@*'], timing: 'approved',
    lint: { id: 'lint', run: `${path.join(dir, 'ok')} {{files}}` }, load: { id: 'load', run: 'true' }, restart: { id: 'restart', run: path.join(dir, 'restart') }, ready: { id: 'ready', run: 'true' },
    test: { id: 'module-selftest', run: `${selftest} {{filter}}`, report: 'selftest' }, targeted: { test: `${selftest} {{tests}}` }
  } }
}

/** An Implementation run: `tokens[round]` is what the author writes, `audit({ round, recheck })` a review (approved without one). */
async function scenario ({ dir, tokens, audit = null, requirement = 'required' }) {
  const log = []
  let engine = null
  const script = async (turn) => {
    const { stepId, round, prompt } = turn
    if (stepId.startsWith('brief')) return fence({ targetRole: 'worker', prompt: 'Do the work.', windowDecision: 'keep' })
    if (stepId === 'implement') {
      log.push(`author ${round}`)
      const file = path.join(engine.run.workspace.path, '@c/a/x.mjs')
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, `${tokens[Math.min(round, tokens.length - 1)]}\n`)
      return fence({ summary: 'Implemented', basedOnRevision: revision(prompt) })
    }
    if (stepId.startsWith('audit-')) {
      const recheck = prompt.includes('Re-review of revision')
      log.push(`${recheck ? 're-review' : 'audit'} ${round}`)
      if (prompt.includes('This targeted drive failed only on tests that scan the whole tree')) log.push('told')
      return fence({ verdict: 'approved', artifactRevision: revision(prompt), findings: [], priorFindings: [], ...(audit?.({ round, recheck }) ?? {}) })
    }
    if (stepId === 'confirm') return fence({ satisfied: true, criteria: [{ id: 'AC1', met: true }], revision: revision(prompt) })
    return scriptFor()(turn)
  }
  const target = await tools(dir)
  const f = await engineFixture({ playbook: 'implementation', script })
  await fs.appendFile(path.join(f.configRoot, 'playbooks/implementation.yaml'), `\nchecks: ${JSON.stringify({ requirement, target })}\n`)
  const runOptions = { participants: { 'auditor-1': { model: 'gpt-6-astra' } } }
  const resolved = await resolvePlaybook('implementation', { root: f.configRoot, runOptions, projectId: P })
  if (!resolved.ok) throw new Error(resolved.errors.map((e) => e.message).join('; '))
  engine = await startRun({
    expectConfigHash: resolved.resolved.configHash, playbookId: 'implementation', issue: { ...f.issue, project: P },
    issuePath: f.issuePath, projectPath: f.projectPath, harnesses: f.harnesses, stepStore: f.stepStore, workspaceProvider: f.workspaceProvider,
    configRoot: f.configRoot, probe: f.probe, clock: f.clock, deliveryProvider: f.delivery, runOptions
  })
  await engine.drive()
  return { engine, log, drives: () => engine.run.checkHistory.map((h) => `${h.tier} ${h.gating}`) }
}
const awaiting = { verdict: 'changes-needed', findings: [{ ...blocking('needs-drive'), awaitsCheck: true }] }

export default async function (t) {
  const temps = []
  const temp = async () => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-tw-'))); temps.push(d); return d }
  try {
    t.section('the first revision has a failure of its own beside the base\'s; the repair leaves only the base\'s')
    {
      const { engine, log, drives } = await scenario({ dir: await temp(), tokens: ['own', 'fixed'] })
      t.eq('one repair, one targeted drive, one modules drive, no further author round', [log.filter((l) => l.startsWith('author')), drives()], [['author 0', 'author 1'], ['modules failed', 'targeted failed', 'modules passed']])
      const [first, targeted, last] = engine.run.checkHistory
      t.eq('the base passed the candidate\'s own test only', [first.moduleProof?.state, first.moduleProof?.base?.passed], ['unproven', ['unit/one']])
      t.eq('the failed test ran, so it is not missing', [targeted.targeted.missing, targeted.awaitsModules], [[], true])
      t.ok('the auditor is told why no answer exists yet', log.includes('told'), log.join(', '))
      t.eq('the modules drive proves the inheritance itself', [last.moduleProof?.state, last.inheritedFailures.map((x) => x.test)], ['inherited', [GUARD]])
      t.eq('the run completes', engine.run.status, 'completed', String(engine.run.blockedReason))
      await releaseWorkspace(engine)
    }

    t.section('the repair takes the failing tree-wide test out of the modules drive, or the drive skips it: the gate stays closed')
    for (const [token, requirement] of [['unselect'], ['unrun'], ['moved'], ['unselect', 'optional']]) {
      const { engine, drives } = await scenario({ dir: await temp(), tokens: ['own', token], requirement })
      t.eq(`${token} (${requirement ?? 'required'}): the drive that does not show the test proves nothing`, drives().slice(0, 3), ['modules failed', 'targeted failed', 'modules unavailable'])
      t.ok(`${token}: the check names it`, (engine.run.checkResults.at(-1)?.error ?? '').includes(GUARD), engine.run.checkResults.at(-1)?.error)
      t.ok(`${token}: the run is not completed`, engine.run.status !== 'completed', engine.run.status)
      await releaseWorkspace(engine)
    }

    t.section('a check that owes an answer blocks also where checks are optional; a stopped refresh keeps its request')
    {
      const gates = (requirement, check) => requirementMet(requirement, gatingResult(check, {}), check)
      const unavailable = { result: 'unavailable' }
      t.eq('optional', [gates('optional', unavailable), gates('optional', { ...unavailable, unproven: true }), gates('optional', { result: 'failed' }), gates('optional', { result: 'passed' })], [true, false, false, true])
      t.eq('required and none', [gates('required', unavailable), gates('none', { ...unavailable, unproven: true })], [false, true])
      const closure = (requirement, check, awaitsModules) => EngineClosureEvidence.prototype.closureChecks.call({ snapshot: { checks: { requirement } },
        run: { approvals: [], checkResults: check ? [{ revision: 'r', tier: 'modules', ...check }] : [], checkHistory: [{ revision: 'r', tier: 'targeted', result: 'failed', awaitsModules }] } }, { current: 'r', identities: new Set(['r']) }).checksSatisfied
      t.eq('a failure left to a modules drive that could not run, or is missing', [closure('optional', unavailable, true), closure('optional', null, true), closure('optional', { result: 'passed' }, true)], [false, false, true])
      t.eq('the same without such a failure', [closure('optional', unavailable, false), closure('optional', null, false)], [true, true])
      const refresh = async (check) => {
        const calls = []
        const controller = new AbortController()
        const run = { status: 'running', checkRefresh: { pending: true, revision: 'r', target: {} }, checkHistory: [], checkResults: [{ revision: 'r', result: 'passed' }] }
        const engine = { run, controller, clock: { iso: () => 'now' }, maybeRunChecks: async () => { controller.abort(); if (check) run.checkHistory.push(check) },
          settleAbort: async () => { calls.push('settled') }, recordReviewRounds: async () => {}, persist: async ({ type }) => { calls.push(type) } }
        return [await EngineDriveGuards.prototype.checksBeforeLoop.call(engine), run.checkRefresh.pending, calls]
      }
      t.eq('stopped in the wait for a module: the old pass answers nothing', await refresh(null), [false, true, ['settled']])
      t.eq('stopped after the drive answered', await refresh({ revision: 'r' }), [true, false, ['checks-refresh-completed']])
    }

    t.section('the same with a reviewer that only waits for the modules drive')
    {
      const { engine, log, drives } = await scenario({ dir: await temp(), tokens: ['own', 'fixed'], audit: ({ round, recheck }) => round === 1 && !recheck ? awaiting : null })
      t.eq('the drive runs once and the seat reviews the same revision again', [log.filter((l) => l !== 'told'), drives()], [['author 0', 'audit 0', 'author 1', 'audit 1', 're-review 1'], ['modules failed', 'targeted failed', 'modules passed']])
      t.eq('the run completes', engine.run.status, 'completed', String(engine.run.blockedReason))
      await releaseWorkspace(engine)
    }

    t.section('a targeted failure of the candidate\'s own, a finding of the reviewer\'s own: the author answers, nothing is driven for it')
    {
      const { engine, log, drives } = await scenario({ dir: await temp(), tokens: ['own', 'own again', 'fixed'] })
      t.eq('the unrepaired revision gets no modules drive', [log.filter((l) => l.startsWith('author')).length, drives()], [3, ['modules failed', 'targeted failed', 'targeted failed', 'modules passed']])
      t.eq('only the last targeted failure is left to the modules drive', engine.run.checkHistory.map((h) => h.awaitsModules ?? false), [false, false, true, false])
      await releaseWorkspace(engine)
      const mixed = await scenario({ dir: await temp(), tokens: ['own', 'fixed', 'fixed more'], audit: ({ round }) => round === 1 ? { verdict: 'changes-needed', findings: [...awaiting.findings, blocking('real')] } : null })
      t.eq('a mixed round is not driven', [mixed.log.filter((l) => l.startsWith('author')).length, mixed.drives()], [3, ['modules failed', 'targeted failed', 'targeted failed', 'modules passed']])
      await releaseWorkspace(mixed.engine)
    }

    t.section('a tree-wide failure the candidate caused: the base was seen to pass it, so the author answers')
    {
      const dir = await temp()
      await fs.writeFile(path.join(dir, 'clean-base'), '')
      const { engine, drives } = await scenario({ dir, tokens: ['wide', 'wide still', 'fixed'] })
      t.eq('no modules drive for the unrepaired revision', drives(), ['modules failed', 'targeted failed', 'targeted passed', 'modules passed'])
      t.eq('nothing was left to the modules drive', engine.run.checkHistory.some((h) => h.awaitsModules), false)
      await releaseWorkspace(engine)
    }

    t.section('the comparison\'s restart fails before any test: no author round, no delivery, and Refresh checks answers')
    {
      for (const [label, audit] of [['approved', null], ['waiting for the drive', ({ recheck }) => recheck ? null : awaiting]]) {
        const dir = await temp()
        await fs.writeFile(path.join(dir, 'fail-restart'), '2')
        const { engine, log } = await scenario({ dir, tokens: ['fine'], audit })
        const check = engine.run.checkResults.at(-1)
        t.eq(`${label}: the loop stops`, [engine.run.status, engine.run.blockedReason, log.filter((l) => l.startsWith('author')).length], ['blocked', 'checks-inconclusive', 1])
        t.eq(`${label}: the gate stays closed`, [engine.run.checkHistory.at(-1).gating, engine.run.checkHistory.at(-1).inconclusive, engine.run.delivery?.status ?? null], ['failed', true, null])
        t.ok(`${label}: the cause is named`, /candidate instance did not reach the tests or did not finish them \(restart failed\)/.test(interruptedModuleProof(check)) && /No author round/.test(explainRun(engine.run).detail ?? ''), JSON.stringify([interruptedModuleProof(check), explainRun(engine.run).detail]))
        t.eq(`${label}: Refresh checks is offered`, [checksOnlyBlock(engine.run), refreshChecksUnavailable(engine.run)], [true, null])
        if (audit) {
          let refused = null
          await engine.acceptCheckResult({ failures: [GUARD], reason: 'x', revision: engine.run.revisions.at(-1).fingerprint, actor: 'test' }).catch((error) => { refused = error })
          t.ok(`${label}: nobody can accept it while the reviewer did not approve`, refused && !engine.run.delivery?.status, String(refused?.message))
        }
        await engine.refreshClosureChecks()
        await engine.drive()
        t.eq(`${label}: the same revision completes without the author`, [engine.run.status, engine.run.revisions.length, log.filter((l) => l.startsWith('author')).length], ['completed', 1, 1], String(engine.run.blockedReason))
        await releaseWorkspace(engine)
      }
    }

    t.section('what is left to the modules drive, and what is not')
    {
      const failure = { command: 'module-selftest-1', test: GUARD, module: '@c/guards' }
      const known = { ...failure, treeWide: true }
      const pattern = { key: 'k', tests: [GUARD], signatures: { [GUARD]: 'same' } }
      const check = { tier: 'targeted', result: 'failed', modules: { selftestFailures: [failure] }, targeted: { tests: [GUARD], missing: [] } }
      const drive = { tier: 'modules', result: 'failed', namedFailures: [known], failurePattern: pattern }
      const leaves = (c = {}, h = {}, p = pattern) => awaitsModulesDrive({ check: { ...check, ...c }, pattern: p, history: [{ ...drive, ...h }] })
      t.eq('the same failure of a tree-wide test', leaves(), true)
      t.eq('one an earlier revision proved inherited', leaves({}, { namedFailures: undefined, failurePattern: undefined, inheritedFailures: [known], moduleProof: { state: 'inherited', signatures: ['same'] } }), true)
      const proof = { state: 'unproven', command: 'module-selftest-1', base: { result: 'failed', commands: [{ id: 'module-selftest-1', passed: false }], passed: [] } }
      const cut = { state: 'unproven', command: 'module-selftest-1', signatures: ['same'], candidate: { result: 'failed', commands: [{ id: 'restart', passed: false }] } }
      t.eq('one whose comparison never reached the tests, which leaves no pattern', leaves({}, { failurePattern: undefined, moduleProof: cut }), true)
      t.eq('but not when its signatures cannot be told apart', leaves({}, { failurePattern: undefined, moduleProof: { ...cut, signatures: ['same', 'x'] } }), false)
      t.eq('one the base failed too, beside a new failure', leaves({}, { moduleProof: proof }), true)
      for (const [label, ...given] of [
        ['a test that is not tree-wide', {}, { namedFailures: [failure] }],
        ['another diagnosis (another file)', {}, { failurePattern: { ...pattern, signatures: { [GUARD]: 'other' } } }],
        ['an incomplete drive or a report without details', {}, {}, null],
        ['a named test the report does not show', { targeted: { tests: [GUARD, 'unit/one'], missing: ['unit/one'] } }],
        ['a second failure', { modules: { selftestFailures: [failure, { ...failure, test: 'unit/one' }] } }],
        ['no test named', { modules: { selftestFailures: [] } }],
        ['a drive that could not run', { result: 'unavailable' }],
        ['a test the base passed', {}, { moduleProof: { ...proof, base: { ...proof.base, passed: [GUARD] } } }],
        ['an older record that does not say what the base passed', {}, { moduleProof: { ...proof, base: { ...proof.base, passed: undefined } } }]
      ]) t.eq(label, leaves(...given), false)
      t.eq('a later modules drive that could not run', awaitsModulesDrive({ check, pattern, history: [drive, { tier: 'modules', result: 'unavailable' }] }), false)
      t.eq('one that was not run at all changes nothing', awaitsModulesDrive({ check, pattern, history: [drive, { tier: 'modules', result: 'not-run' }] }), true)
      t.eq('no earlier modules drive', awaitsModulesDrive({ check, pattern, history: [] }), false)
      for (const [label, end, expected] of [['a timeout', { timedOut: true, exitCode: 124 }, true], ['a signal', { signal: 'SIGKILL', exitCode: null }, true], ['no launch', { unavailable: true, exitCode: 127 }, true], ['a failed test', { exitCode: 1 }, false]]) {
        const timed = { result: 'failed', ...attemptTiming({ commands: [{ id: 'restart', passed: true, exitCode: 0 }, { id: 'module-selftest-1', passed: false, ...end }] }) }
        const compared = { tier: 'modules', result: 'failed', modules: { selftestFailures: [known], proof: { ...proof, candidate: { result: 'failed', commands: [{ id: 'module-selftest-1', passed: false }] }, base: { ...timed, passed: [GUARD] } } } }
        t.eq(`the test command of the base ends by ${label}`, [/base instance did not reach the tests or did not finish them \(module-selftest-1 failed\)/.test(interruptedModuleProof(compared) ?? ''), baseRefutes(compared.modules.proof, GUARD)], [expected, !expected])
      }
      t.eq('a base that never reached its tests refutes nothing', baseRefutes({ ...proof, base: { result: 'failed', commands: [{ id: 'restart', passed: false }] } }, GUARD), false)
    }
  } finally {
    for (const d of temps) await fs.rm(d, { recursive: true, force: true })
    await cleanupFixtures?.()
  }
}
