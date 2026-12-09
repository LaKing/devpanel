// Comparing a candidate's check with its baseline.
import fs from 'node:fs/promises'
import path from 'node:path'
import { CHECK_DIR, NL } from './basics.mjs'

/**
 * What changed between the candidate as materialised and as it is after the
 * commands. Entries are compared by their whole identity — content hash AND
 * mode — and a path the candidate itself deleted (a `deleted` entry) is
 * expected to be absent; only its reappearance is a change.
 */
export function compareCandidate (beforeEntries, afterEntries) {
  const identity = (e) => `${e.contentHash}|${e.mode ?? ''}`
  const before = new Map(beforeEntries.filter((e) => e.status !== 'deleted').map((e) => [e.path, identity(e)]))
  const expectedAbsent = new Set(beforeEntries.filter((e) => e.status === 'deleted').map((e) => e.path))
  const after = new Map(afterEntries.filter((e) => e.status !== 'deleted').map((e) => [e.path, identity(e)]))
  const modified = [...before].filter(([p, id]) => after.has(p) && after.get(p) !== id).map(([p]) => p)
  const deleted = [...before.keys()].filter((p) => !after.has(p))
  const reappeared = [...expectedAbsent].filter((p) => after.has(p))
  const added = [...after.keys()].filter((p) => !before.has(p) && !expectedAbsent.has(p))
  return { modified, deleted, reappeared, added }
}

export async function compareWithBaseline ({ runDir, baseline, candidate, maxLines = 40 }) {
  const lines = async (check, id) => {
    try { return (await fs.readFile(path.join(runDir, check.dir, `${id}.stdout`), 'utf8')).replace(CHECK_DIR, 'devpanel-check-*').split(NL).map((l) => l.trimEnd()).filter(Boolean) } catch { return null }
  }
  const counted = (list) => { const m = new Map(); for (const l of list) m.set(l, (m.get(l) ?? 0) + 1); return m }
  const commands = []
  for (const c of candidate.commands ?? []) {
    const b = (baseline.commands ?? []).find((x) => x.id === c.id)
    if (!b) { commands.push({ id: c.id, baseline: 'not run', candidatePassed: c.passed }); continue }
    const [bl, cl] = [await lines(baseline, c.id), await lines(candidate, c.id)]
    if (!bl || !cl) { commands.push({ id: c.id, baselinePassed: b.passed, candidatePassed: c.passed, output: 'unavailable' }); continue }
    const [bm, cm] = [counted(bl), counted(cl)]
    const added = [...cm.keys()].filter((l) => (cm.get(l) ?? 0) > (bm.get(l) ?? 0))
    const removed = [...bm.keys()].filter((l) => (bm.get(l) ?? 0) > (cm.get(l) ?? 0))
    if (!added.length && !removed.length && b.passed === c.passed) continue
    commands.push({ id: c.id, baselinePassed: b.passed, candidatePassed: c.passed,
      addedCount: added.length, removedCount: removed.length,
      added: added.slice(0, maxLines).map((l) => l.slice(0, 240)), removed: removed.slice(0, maxLines).map((l) => l.slice(0, 240)) })
  }
  return { baselineDir: baseline.dir, baselineResult: baseline.result, baseCommit: baseline.baseCommit ?? null, commands,
    unchanged: (candidate.commands ?? []).filter((c) => !commands.some((x) => x.id === c.id)).map((c) => c.id),
    instruction: 'Lines only the candidate printed (added) and only the base printed (removed), per command, both runs of the same target on this host. A FAIL line in added is a failure the change introduced; one in removed is a failure it fixed. Commands listed as unchanged printed the same lines and passed or failed alike on both.' }
}
