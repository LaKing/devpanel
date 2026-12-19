// Stored selftest results and the full verification: a cycle uses none and writes none, but what fails in it, or is cut
// short, is voided like any check's, or a module it found broken would be taken as tested by the next run.
import fs from 'node:fs/promises'
import path from 'node:path'

import { selftestEntries } from '../baseline-failures.mjs'
import { runChecks } from '../checks.mjs'
import { baselineOf } from '../fingerprint.mjs'
import { readReports } from '../full-verification-drive.mjs'
import { parseReading } from '../module-hooks.mjs'
import { poolDirectory } from '../module-locks.mjs'
import { poolIdOf, poolMembers } from '../module-pool.mjs'
import { readRegularFile, writeJson } from '../persistence.mjs'
import { baseFiles, exitedOnItsOwn, moduleChecksums } from '../modules-tier.mjs'
import { beginTesting, endTesting, liveModuleDir } from './content.mjs'
import { storedSupport } from './drive.mjs'
import { readAnswer } from './format.mjs'

/*
 * <pool>/cycles/<project>.json: the contents the project's last whole suite tested and which of their modules failed.
 * A module that fails now with the contents it passed with then is a failure that testing by changed modules would
 * have missed: its code, its tests, its direct dependencies and the core are the same, so nothing had asked for it.
 */
const lastFile = (pool, project) => path.join(poolDirectory(pool), 'cycles', `${encodeURIComponent(project)}.json`)

/** `failing`: Map(module -> tests). Returns `{ since, missed: [{ module, tests }], changed }`, or null without an earlier cycle to hold it against. */
async function missedSince (file, { identities, failing }) {
  const last = await readRegularFile(file, 'utf8').then(JSON.parse).catch(() => null)
  if (!last?.contents) return null
  const missed = [...failing].filter(([m]) => identities.has(m) && last.contents[m] === identities.get(m) && !last.failed.includes(m)).map(([module, tests]) => ({ module, tests }))
  return { since: { driveId: last.driveId, at: last.at }, missed, changed: [...identities].filter(([m, identity]) => last.contents[m] !== identity).map(([m]) => m).sort() }
}

/**
 * A cycle's session on its snapshot, opened before the suite: the modules' checksums, the identities the pool's
 * reader gives them, and the mark that they are under test. Null when the snapshot's framework stores no results.
 * A reader that fails is said on the entry (`reading`) and changes nothing of the cycle's verdict.
 */
export async function openCycle ({ config, project, projectPath, modules, workspace, home, driveId, clock, signal }) {
  const support = await storedSupport({ root: workspace.path, target: { modules }, projectPath })
  if (!support.supported) return null
  const pool = poolIdOf(project, config ?? new Map()) ?? `project:${project}`
  const checksums = moduleChecksums(baseFiles(await baselineOf(workspace.path)), modules.collections)
  const reader = poolMembers(pool, config ?? new Map()).map((id) => config.get(id)?.modulePool?.hookReader).find(Boolean) ?? null
  let reading = { state: 'undeclared', reason: 'no reader is declared' }
  let identities = new Map()
  if (reader) {
    try {
      const read = await runChecks({ target: { kind: 'local', commands: [{ id: 'hook-reader', ...reader }] }, revision: null, prepared: { tree: workspace.path, identity: { project, snapshot: workspace.baseCommit ?? null } }, dirName: 'contents', workspacePath: workspace.path, runDir: home, collections: modules.collections, runId: driveId, clock, signal })
      if (read.result !== 'passed') throw new Error(read.error ?? (read.commands[0]?.stderr?.trim().slice(-300) || read.result))
      const { contents } = parseReading(await fs.readFile(path.join(home, read.dir, 'hook-reader.stdout'), 'utf8'))
      reading = { state: contents.state, ...(contents.reason ? { reason: contents.reason } : {}) }
      // Bound to the bytes it read, as a run's reading is (engine/revision-modules.mjs).
      identities = new Map((contents.list ?? []).filter((c) => read.moduleChecksums[c.module] === checksums[c.module]).map((c) => [c.module, c.identity]))
    } catch (error) { reading = { state: 'failed', reason: error.message } }
  }
  const contents = await Promise.all(Object.entries(checksums).map(async ([module, checksum]) => ({ module, checksum, dir: await liveModuleDir(projectPath, module), identity: identities.get(module) ?? null })))
  const mark = await beginTesting(pool, contents, { runId: driveId, clock })

  return {
    /** The suite is over, however it ended: `check` its drive (null when none began), `flaky` the tests that passed alone afterwards. */
    async settle ({ check = null, target = null, suiteId = null, flaky = [] }) {
      const marks = new Map()
      let selection = null
      const put = (module, reason, remove) => { if (!marks.has(module)) marks.set(module, { reason, remove }) }
      const record = (check?.commands ?? []).find((c) => c.id === suiteId)
      if (record && !check.partitionFailure && (record.passed || exitedOnItsOwn(record))) {
        const passedAlone = new Set(flaky.map((f) => f.test))
        const stdout = await fs.readFile(path.join(home, check.dir ?? '', `${suiteId}.stdout`), 'utf8').catch(() => '')
        const failing = (await readReports({ runDir: home, check, target })).flatMap((r) => r.report ? selftestEntries(r.report) : []).filter((e) => e.state === 'FAIL' && !passedAlone.has(e.test))
        for (const f of readAnswer(stdout).failed) if (!f.test || !passedAlone.has(f.test)) put(f.module, 'failed', true)
        for (const e of failing) if (e.module) put(e.module, 'failed', true)
        // A failure nobody tied to a module speaks of them all: none is used again, but no file goes on that word.
        if (failing.some((e) => !e.module) || (!record.passed && !failing.length && !marks.size)) for (const c of contents) put(c.module, 'failed', false)
        // A reading that did not take place leaves the last cycle's word: it is still what the next one is held against.
        if (identities.size) {
          const tests = new Map()
          for (const e of failing) if (e.module) tests.set(e.module, [...new Set([...(tests.get(e.module) ?? []), e.test])])
          const file = lastFile(pool, project)
          selection = await missedSince(file, { identities, failing: tests })
          await writeJson(file, { driveId, at: clock.iso(), contents: Object.fromEntries(identities), failed: [...tests.keys()] })
        }
      } else if (record || check?.partitionFailure) for (const c of contents) put(c.module, 'interrupted', true)
      const voided = await endTesting(pool, contents, mark, marks, { runId: driveId, clock })
      return { reading, ...(selection ? { selection } : {}), voided: voided.length, removed: voided.filter((v) => v.file === 'removed').map((v) => v.module), unproven: voided.filter((v) => v.file === 'unproven').map((v) => v.path) }
    }
  }
}
