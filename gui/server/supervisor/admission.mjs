// Run supervisor part: admission of a start: the cleanup barrier, the project admission lock, harness adapters
// and their probes.
import fs from 'node:fs/promises'
import path from 'node:path'
import { HARNESS_LOAD_FAILURES, harnessUnavailable } from '../runtime/engine.mjs'
import { admissionLockFile, withIssueLock } from '../issue-locks.mjs'
import { openCleanup, syncBarrier } from '../runtime/cleanup-barrier.mjs'
import { createProbeExecutor } from '../runtime/probe-budget.mjs'
import * as store from '../runtime/store.mjs'
import { inquiryClosed } from '../inquiry.mjs'
import { err } from './basics.mjs'

export function admissionPart (sup) {
  /*
   * In-place runs whose open cleanup entries the project barrier file could not
   * be written with, by project directory: admission stays closed on them all
   * the same (P3-3), and every in-place admission tries the write again. The
   * run records are what makes this durable: reconcile rebuilds the barrier
   * from them at every start.
   */
  const unrecorded = new Map()

  async function keepOnBarrier (projectDir, run) {
    if (!run) return
    const dir = path.resolve(projectDir)
    const held = unrecorded.get(dir) ?? new Map()
    try {
      await syncBarrier(dir, run, { at: new Date().toISOString(), by: 'supervisor' })
      held.delete(run.runId)
    } catch (error) {
      held.set(run.runId, { run, error: error.message })
    }
    if (held.size) unrecorded.set(dir, held)
    else unrecorded.delete(dir)
  }

  /** The open entries held here for a project, after writing them again from the run's record as it is now. */
  async function unrecordedBarrier (projectDir) {
    const dir = path.resolve(projectDir)
    for (const { run } of [...(unrecorded.get(dir)?.values() ?? [])]) {
      const now = await store.readRun(path.join(dir, run.issue?.id ?? ''), run.runId).catch(() => null)
      await keepOnBarrier(dir, now ?? run)
    }
    return [...(unrecorded.get(dir)?.values() ?? [])].flatMap(({ run, error }) => openCleanup(run).map((e) => ({
      issueId: run.issue?.id ?? null, runId: run.runId, tag: e.tag, structural: e.structural, unrecorded: error
    })))
  }

  /**
   * The project's durable admission lock (Phase 4, R4-2): start, resume,
   * recovery, finalize, inquiry close/acknowledge/reopen and inquiry packing
   * all take it, so their checks and the state they change cannot interleave —
   * across processes too (pid, boot id and start time, dead-owner proof).
   * Pack, restore and delete of an issue take it too (issues.js); a caller that
   * already holds it passes `admissionHeld`. Held past the wait: ISSUE_BUSY (409, retryable).
   */
  // The project is validated BEFORE the lock path is built from it: the lock
  // creates its directory, and a name such as `..` would put it outside issues/.
  const admission = async (project, fn) => {
    if (!sup.issues.ISSUES_DIR) return fn()
    await sup.issues.requireProject(project)
    return withIssueLock(admissionLockFile(sup.issues.ISSUES_DIR, project), { purpose: 'admission', waitMs: sup.admissionWaitMs, mkdir: true }, fn)
  }

  /** A closed inquiry is terminal until reopened; an inquiry runs only as one. */
  function inquiryAdmission (issue, { playbookId = null, runOptions = null } = {}) {
    if (inquiryClosed(issue)) throw err(409, `inquiry ${issue.id} is closed (${issue.inquiry.closure.action} of run ${issue.inquiry.closure.runId}); reopen it before starting or continuing a run`)
    if (playbookId === null) return
    if (issue.kind === 'inquiry' && (playbookId !== 'analysis' || runOptions?.inquiry !== true)) throw err(409, 'an inquiry runs only the analysis playbook as an inquiry (preview it through inquire)')
    if (issue.kind !== 'inquiry' && runOptions?.inquiry === true) throw err(409, 'only an inquiry runs as an inquiry')
  }

  /** Cache loaded harness modules by path + mtimeMs so repeated runs do not leak V8 ESM entries. */
  const harnessCache = new Map()

  /**
   * Every adapter in the harness directory, keyed by its filename.
   *
   * Enumerated rather than listed: an adapter that exists on disk but is not
   * named here would look, to a roster entry that references it, exactly like
   * one that was never written.
   */
  async function loadHarnesses () {
    const adapters = {}
    Object.defineProperty(adapters, HARNESS_LOAD_FAILURES, { value: {} })   // not enumerable: callers list the adapters
    let files = []
    try {
      files = (await fs.readdir(sup.harnessDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
        .map((e) => e.name)
    } catch {
      return adapters
    }
    for (const file of files) {
      const id = file.slice(0, -4)
      if (['shared', 'fence', 'config-guard', 'mcp-devpanel'].includes(id)) continue   // helpers and the broker's MCP shim, not runtimes
      const fullPath = path.join(sup.harnessDir, file)
      try {
        const mtimeMs = (await fs.stat(fullPath)).mtimeMs
        const cached = harnessCache.get(fullPath)
        if (cached && cached.mtimeMs === mtimeMs) {
          adapters[id] = cached.mod
        } else {
          const mod = await import(`${fullPath}?t=${mtimeMs}`)
          harnessCache.set(fullPath, { mtimeMs, mod })
          adapters[id] = mod
        }
      } catch (error) { adapters[HARNESS_LOAD_FAILURES][id] = error }
    }
    return adapters
  }

  const probeFor = (harnesses) => createProbeExecutor({
    load: async (harnessId) => {
      const adapter = harnesses[harnessId]
      if (!adapter) throw new Error(harnessUnavailable(harnesses, harnessId) ?? `no adapter for harness "${harnessId}"`)
      return adapter
    },
    allowPaid: true,
    maxInvocations: sup.maxProbeInvocations
  })

  return { unrecorded, keepOnBarrier, unrecordedBarrier, admission, inquiryAdmission, loadHarnesses, probeFor }
}
