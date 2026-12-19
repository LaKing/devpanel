// Issue bundle: what is kept beside a bundle: run records, result texts, staging operations, and a run worktree
// saved as a patch.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { renderResult } from '../run-result-step.mjs'
import { worktreeGitArgs, engineGitEnv } from '../runtime/engine-git.mjs'
import { readJournalFinding } from '../runtime/store.mjs'
import { locksModules } from '../runtime/module-locks.mjs'
import { run, BIG, exists, readJson } from './files.mjs'
import { journalWorthKeeping } from './packed.mjs'

/** Each run's record, with the configuration hash it was cut from, and whether that writes code, made explicit. */
export async function runRecords (dir) {
  const runsDir = path.join(dir, 'runs')
  const out = []
  for (const entry of await fs.readdir(runsDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || /^(worktree|workspace)-/.test(entry.name)) continue
    const record = await readJson(path.join(runsDir, entry.name, 'run.json')).catch(() => null)
    if (!record) continue
    if (!record.playbook?.configHash || record.playbook.writesCode == null) {
      const snapshot = await readJson(path.join(runsDir, entry.name, 'resolved-playbook.json')).catch(() => null)
      const hash = snapshot?.configHash ?? snapshot?.snapshotOf ?? null
      record.playbook = { ...record.playbook, ...(hash && !record.playbook?.configHash ? { configHash: hash } : {}), ...(record.playbook?.writesCode == null && snapshot?.phases ? { writesCode: locksModules(snapshot) } : {}) }
    }
    // The journal finding and its retirement live beside run.json, not in it: kept on the packed record so time to
    // response (notifications/waits.mjs) still reads when a journal recovery began and was retired or handled.
    // Always present (null when there is nothing to keep): a record without the key was packed before it existed,
    // and its journal is read from the bundle itself (packedJournals).
    record.journalTiming = journalWorthKeeping(await readJournalFinding(dir, entry.name).catch(() => null))
    const outputs = {}
    for (const f of await fs.readdir(path.join(runsDir, entry.name, 'outputs')).catch(() => [])) {
      const o = await readJson(path.join(runsDir, entry.name, 'outputs', f)).catch(() => null)
      if (o) outputs[f.replace(/\.json$/, '')] = o
    }
    out.push({ record, outputs })
  }
  return out.sort((a, b) => String(a.record.startedAt ?? '').localeCompare(String(b.record.startedAt ?? '')))
}

/** Each run's result: its written result.md, else the same account rendered now. */
export async function results (dir, runs) {
  const reservations = await readJson(path.join(dir, '.step-reservations.json')).catch(() => [])
  const written = new Map((Array.isArray(reservations) ? reservations : [])
    .map((r) => [/^run-result:(.+)$/.exec(r?.invocationId ?? '')?.[1], r?.folder]).filter(([id]) => id))
  const out = []
  for (const { record, outputs } of runs) {
    const folder = written.get(record.runId)
    const text = folder ? await fs.readFile(path.join(dir, folder, 'result.md'), 'utf8').catch(() => null) : null
    out.push({ runId: record.runId, startedAt: record.startedAt ?? null, status: record.status, folder: folder ?? null, text: text ?? renderResult(record, outputs) })
  }
  return out
}

/** Shared staging deployments of this issue, retries included: what its packed page and the pending list still read. */
export async function stagingOperations (dir) {
  const names = await fs.readdir(path.join(dir, 'operations')).catch(() => [])
  const out = []
  for (const name of names.filter((n) => /^staging-deployment(-.+)?\.json$/.test(n))) {
    const op = await readJson(path.join(dir, 'operations', name)).catch(() => null)
    if (op) out.push({ id: op.id ?? null, status: op.status ?? null, startedAt: op.startedAt ?? null, endedAt: op.endedAt ?? null, ...(op.coverage ? { coverage: op.coverage } : {}) })
  }
  return out
}

const PATCH_LIMIT = 100 * 1024 * 1024

/*
 * A worktree can hold the only copy of work no run delivered. Before one goes,
 * its content is saved as a patch against the run's base, built in a
 * throwaway index so the worktree and its own index are not touched. Anything
 * that cannot be saved stops the packing: the issue stays as it is.
 */
export async function saveWorktreeChanges (dir, runs) {
  const saved = []
  for (const { record } of runs) {
    const wt = path.join(dir, 'runs', `worktree-${record.runId}`)
    if (!await exists(wt)) continue
    // Not a checkout this run made (no git link): kept in the bundle as it is.
    if (!await exists(path.join(wt, '.git'))) continue
    const base = record.workspace?.baseCommit
    if (!base) throw Object.assign(new Error(`run ${record.runId} kept a worktree but no base commit; its changes cannot be saved, so the issue was not packed`), { status: 409 })
    const index = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-archive-')), 'index')
    const env = engineGitEnv({ GIT_INDEX_FILE: index })
    try {
      // Named git directory when the run recorded one (engine-git.mjs): the
      // worktree's own `.git` entry is seat-writable and is not followed.
      const g = worktreeGitArgs(wt, record.workspace?.gitDir ?? null)
      await run('git', [...g, 'read-tree', base], { env, ...BIG })
      await run('git', [...g, 'add', '-A'], { env, ...BIG })
      const { stdout } = await run('git', [...g, 'diff', '--cached', '--binary', base], { env, maxBuffer: PATCH_LIMIT, encoding: 'buffer' })
      if (stdout.length) {
        const target = path.join(dir, 'runs', record.runId, 'artifacts', 'worktree-at-archive.patch')
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, stdout)
      }
    } catch (error) {
      throw Object.assign(new Error(`the worktree of run ${record.runId} could not be saved as a patch (${error.message.split('\n')[0]}); the issue was not packed`), { status: 409 })
    } finally {
      await fs.rm(path.dirname(index), { recursive: true, force: true })
    }
    saved.push(`worktree-${record.runId}`)
  }
  return saved
}
