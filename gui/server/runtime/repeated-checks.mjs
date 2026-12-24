import { createHash } from 'node:crypto'
import { failureFingerprints } from './baseline-failures/output.mjs'
import { interruptedModuleProof, proofSignatures, transient } from './module-proof.mjs'

// A reviewed change and two repair attempts. Equal names alone would also
// match a new assertion in the same test and failures during service startup.
export const REPEATED_CHECK_LIMIT = 3

export async function failurePattern ({ runDir, target, check, baseCommit }) {
  if (!baseCommit || !check?.dir || !check.revision || check.error || check.diagnostic || interruptedModuleProof(check) ||
      check.result !== 'failed' || !check.materialization?.verified || !check.materialization.afterCommands ||
      check.subscribers?.some(s => s.gating !== 'passed')) return null
  let fingerprints
  let names
  let signatures = null   // by test, of a drive on modules: what a later drive of one of them is compared with (targeted-tier.mjs)
  if (check.modules) {
    const rows = check.modules.selftestFailures
    if (!rows?.length || rows.length > 50 || check.modules.reportUnreadable?.length ||
        check.modules.inheritedFailures?.length || rows.some(f => f.fromAnswer || f.modules || f.cause || !f.module || f.command !== target.modules.test.id + '-1')) return null
    const observed = check.modules.proof?.signatures ?? await proofSignatures(runDir, target, check, rows)
    if (!observed || observed.length !== rows.length) return null
    names = rows.map(f => f.test)
    signatures = Object.fromEntries(rows.map((f, i) => [f.test, observed[i]]))
    fingerprints = observed
  } else {
    const failed = check.commands?.filter(c => !c.passed)
    if (!failed?.length || failed.some(c => c.required === false || c.signal || c.timedOut || c.error || c.exitCode !== 1)) return null
    const rows = await failureFingerprints({ runDir, check, target })
    if (!rows.length || rows.some(r => r.unreadable || r.ambiguous || !r.fingerprint || transient.test(r.message))) return null
    const tests = rows.filter(r => r.test && r.test !== '(command)')
    if (failed.some(c => !tests.some(t => t.command === c.id))) return null
    names = tests.map(t => t.test)
    fingerprints = rows.map(r => r.fingerprint)
  }
  const key = createHash('sha256').update(JSON.stringify([baseCommit, fingerprints.toSorted()])).digest('hex')
  return { key, tests: [...new Set(names)].sort().slice(0, 20), ...(signatures ? { signatures } : {}) }
}

// Called once per review round on replay. A refresh of a revision never
// counts as another repair. Continue clears the streak before the next turn.
export function nextStreak (previous, check, revision) {
  const pattern = check?.failurePattern
  if (check?.result !== 'failed' || check.inconclusive || interruptedModuleProof(check) || !pattern?.key || !revision || !check.dir) return null
  const reuse = previous?.key === pattern.key && !previous.revisions.includes(revision) && !previous.drives.includes(check.dir)
  const { signatures, ...shown } = pattern
  return { ...shown, revisions: [...(reuse ? previous.revisions : []), revision], drives: [...(reuse ? previous.drives : []), check.dir] }
}
