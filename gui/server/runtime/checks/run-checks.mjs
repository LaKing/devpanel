// The check runner: rebuilds the candidate from base and patch, proves its fingerprint, and runs the target's
// commands with their logs under the run's checks directory.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { systemClock } from '../clock.mjs'
import { holdDriveSlot } from '../drive-slots.mjs'
import { fingerprint, treeIdentity } from '../fingerprint.mjs'
import { runProcess } from '../process.mjs'
import { repositoryGitArgs } from '../engine-git.mjs'
import { hostPlatform } from '../platform.mjs'
import { LOCAL_HOST } from '../stage-instances.mjs'
import { discardReconstruction, reconstructInto, worktreeDiffDelivery } from '../launch.mjs'
import { discardInstance, withStageInstance } from './stage-instance.mjs'
import { runCommandsLocally, externalise } from './commands.mjs'
import { runCommandsOverSsh } from './ssh.mjs'
import { compareCandidate } from './compare.mjs'
import { openStored } from '../stored-results.mjs'
import { NL } from './basics.mjs'
import { moduleChecksums, revisionFiles } from '../modules-tier.mjs'
import { watchDrive } from '../drive-resources.mjs'

export async function runChecks ({
  target,
  revision,
  fingerprint: fp = null,
  baseCommit,
  baseline = new Map(),
  workspacePath,
  runDir,
  clock = systemClock,
  signal = null,
  // The worktree's git directory recorded at provisioning (engine-git.mjs).
  gitDir = null,
  // `base: true` runs the same target on the base commit alone (no patch), so
  // reviewers can tell what the change altered (compareBaseline). Its
  // directory is named, not numbered: it may run beside a numbered check.
  base = false,
  dirName = null,
  // The host's OS (platform.mjs): decides whether local commands may run at all.
  platform = hostPlatform(),
  // A smoke that may be continued: `{ seconds }`, its keep window. A passing drive
  // then leaves its instance running and says so in `result.kept`.
  keep = null,
  // A full drive that continues a kept smoke: `{ instance, smoke, plan }`. A proof
  // that fails discards the instance and this drive runs from scratch, saying why.
  continueFrom = null,
  // The run this drive belongs to: every command of every drive of it gets it as
  // DEVPANEL_RUN_ID. Not part of the target, so no target key or cache identity moves.
  runId = null,
  // A diagnostic drive (diagnostic-drive.mjs): `{ patchFile }`, applied to the
  // rebuild once it is proved to be the revision. The result then names no
  // revision, only `ofRevision`: it is evidence about a variant, and nothing
  // bound to a fingerprint can read it.
  variant = null,
  // A tree the caller composed (module-hooks.mjs: another pool project at its HEAD with
  // the candidate's framework collections): `{ tree, identity }`. Copied in place of the
  // rebuild; recorded as `prepared`, with no claim to equal the revision's own bytes.
  prepared = null,
  // Told as a wait for a test-drive slot begins and ends (drive-slots.mjs).
  onDriveWait = null,
  onInstanceHeld = null,
  onInstanceReady = null,
  // The full verification (cycle-gates.mjs): the run's gate, asked before a slot or an instance is taken on a
  // staging host; `beforeCycleWait(token)` must confirm the run holds nothing on that host before it waits
  // (false: the drive does not wait and ends unavailable); `resolved` is the cycle's own pinned connection.
  driveGate = null,
  beforeCycleWait = null,
  resolved = null,
  // A removal this drive could not confirm before a full verification wait, handed back to the run's record (engine.keepPendingRemoval).
  onRemovalPending = null,
  // The collections whose modules' checksums the result states (`moduleChecksums`): the bytes a reading was of.
  collections = null,
  // The full verification's write gate (engine.writeGate): the candidate's patch and reconstruction worktree are written into
  // the repository that owns the workspace, a source a cycle may snapshot for a legacy linked worktree.
  writeGate = null,
  // Injected by tests: the slot directory and how long resolving and polling take, and
  // `afterStageRead`, awaited between a held instance's journal reading and its use.
  driveTiming = {}
}) {
  const startedAt = clock.now()
  const dir = path.join(runDir, 'checks', dirName ?? String(await nextIndex(path.join(runDir, 'checks'))).padStart(3, '0'))
  await fs.mkdir(dir, { recursive: true })
  const result = {
    revision: variant ? null : revision,
    ...(variant ? { diagnostic: true, ofRevision: revision } : {}),
    result: 'unavailable',
    target: target?.kind ?? null,
    at: clock.iso(),
    durationMs: null,
    materialization: null,
    commands: [],
    error: null,
    dir: path.relative(runDir, dir)
  }
  const finish = () => { result.durationMs = clock.now() - startedAt; return result }
  // Before any wait for the full verification (a drive's, or its reconstruction's write): the kept smoke instance this
  // drive claimed to continue is removed and confirmed; false when it still stands. It then runs from scratch after the thaw.
  const dropContinued = async () => {
    if (!continueFrom) return true
    const discarded = await discardInstance({ target, instance: continueFrom.instance })
    result.cycleWaitRemoval = { kept: continueFrom.instance?.remoteDir ?? null, passed: Boolean(discarded.passed), ...(discarded.error ? { error: discarded.error } : {}) }
    if (!discarded.passed) {
      // The engine cleared run.keptInstance when this drive claimed it: the failed removal stays on the record
      // (run.pendingRemovals) so every later drive tries it again before it may wait (kept-smoke-instance).
      await onRemovalPending?.({ kind: 'kept-smoke', instance: continueFrom.instance, reason: 'full-verification-wait', lastError: discarded.error ?? discarded.stderr ?? 'not removed' })
      return false
    }
    continueFrom = null
    result.continuation = { continued: false, reason: 'full-verification-wait', detail: 'the kept smoke instance was removed before the drive waited for the full verification' }
    return true
  }
  // Before any wait for the full verification (a drive's, or its reconstruction's write) the drive gives up a kept smoke
  // instance it was to continue, then everything else the run holds on staging (beforeCycleWait): removed and confirmed,
  // else it does not wait (AC6). It then runs from scratch after the thaw.
  const releaseHeld = (driveGate || beforeCycleWait) ? async (token) => {
    if (!(await dropContinued())) return false
    return beforeCycleWait ? beforeCycleWait(token) : true
  } : null
  const ownerRepository = async () => {
    const out = await runProcess({ command: 'git', args: [...repositoryGitArgs(workspacePath, gitDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'] }).catch(() => null)
    return String(out?.stdout ?? '').trim() || (gitDir ?? workspacePath)
  }

  if (!target || !['local', 'ssh'].includes(target.kind)) {
    result.error = 'no usable check target'
    return finish()
  }

  // 1. A candidate rebuilt from base + patch, proven equal to the revision.
  const rebuilt = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-check-'))
  const materialized = { method: target.kind === 'ssh' ? (target.materialize ?? 'archive') : 'reconstruction', verified: false, detail: null }
  result.materialization = materialized
  let stored = null
  try {
    let patch
    if (prepared) await fs.cp(prepared.tree, rebuilt, { recursive: true, verbatimSymlinks: true })
    else {
      // Asked before the first shared Git write and given back once the reconstruction is registered: a drive never holds a
      // write ticket while it waits for a slot or the cycle (the drive gate would take it for a drained write). Before it
      // may wait, everything the run holds on staging goes, as before a drive's own wait (reconstruction-wait-keeps-smoke-instance):
      // the smoke instance this drive claimed to continue, the run's stage instances and every removal still pending,
      // each removed and confirmed (AC6), else it does not wait.
      const ticket = writeGate ? await writeGate([await ownerRepository()], { beforeWait: (token) => releaseHeld ? releaseHeld(token) : dropContinued() }) : null
      try {
        if (base) { patch = path.join(dir, 'base.patch'); await fs.writeFile(patch, '') }
        else {
          const built = await buildPatch({ workspacePath, baseCommit, baseline, fingerprint: fp, revision, runDir, dir, gitDir })
          patch = built.file
          // The digest deliver() took of the bytes it wrote and verified, kept with the record so a later
          // reader can prove the retained artifact is those bytes (retained-work.mjs).
          result.artifact = { ref: path.relative(runDir, built.file), patchHash: built.patchHash ?? null }
        }
        await reconstructInto({ dir: rebuilt, workspacePath, baseCommit, patchFile: patch, gitDir })
      } finally {
        ticket?.release()
      }
    }
    let check = await fingerprint(rebuilt, prepared ? { clock } : { baseCommit, baseline, clock })
    if (prepared) Object.assign(result, { prepared: prepared.identity })
    // The base is the commit itself, checked out unchanged; its fingerprint is
    // recorded rather than compared with a revision it does not have.
    if (base) {
      // Inheritance additionally requires the checkout to agree with the
      // launch snapshot, including file modes, without any additions.
      const baseMatchesSnapshot = Boolean(baseline?.size) && check.entries.every(e => e.status === 'unchanged')
      Object.assign(result, { baseCommit, baseFingerprint: check.fingerprint, baseMatchesSnapshot })
    }
    materialized.verified = base || Boolean(prepared) || check.fingerprint === revision
    if (prepared) materialized.detail = 'a composed tree (prepared), not a rebuild of the revision'
    if (!materialized.verified) {
      materialized.detail = `rebuilt candidate fingerprints to ${check.fingerprint.slice(0, 23)}…, not the revision under check`
      result.error = 'candidate could not be materialised to the revision'
      return finish()
    }
    // What the revision itself changed against the run's base: only a manifest among these is the run's to install
    // (dependency-sync.mjs). A base drive and a composed tree have no such reading.
    const changedEntries = base || prepared ? [] : check.entries
    if (variant) {
      check = await applyVariant({ rebuilt, patchFile: variant.patchFile, revisionPrint: check.fingerprint, result, baseCommit, baseline, clock, signal })
      if (!check) return finish()
    }
    // The bytes this drive tests, the same for a candidate and a base of one tree (selftest-history.mjs).
    result.treeIdentity = treeIdentity(check.entries)
    if (collections) result.moduleChecksums = moduleChecksums(revisionFiles(check.entries), collections)
    // A tier whose framework stores results: what its test command claims, is given and answers (stored-results.mjs).
    if (target.stored) stored = await openStored({ stored: target.stored, entries: check.entries, target, result, dir, runDir, runId, clock, signal, platform, onWait: onDriveWait })

    // 2. Commands, in the isolated candidate, or on the target host.
    // A tier on a stage instance (instance-drive.mjs) runs between taking the instance and settling what the drive left of it.
    const instanced = { target, result, runId, runDir, clock, signal, onWait: onDriveWait, driveTiming, entries: changedEntries, onInstanceHeld, onInstanceReady, gate: driveGate, beforeCycleWait: releaseHeld }
    // Measure execution separately from time in the instance and cycle queues.
    const measured = run => async (...args) => {
      let finish
      try { finish = watchDrive({ platform }) } catch {}
      try { return await run(...args) } finally {
        if (finish) {
          try { result.resources = await finish(result.commands) } catch {}
        }
      }
    }
    if (target.kind === 'local') {
      await withStageInstance({ ...instanced, host: LOCAL_HOST }, measured((driven, afterStep) => runCommandsLocally({ stored, target: driven, afterStep, cwd: rebuilt, dir, result, clock, signal, platform, runId, onDriveWait })))
    } else {
      const drive = await holdDriveSlot({ target, result, clock, runId, signal, onWait: onDriveWait, ...driveTiming, gate: target.stageInstance ? null : driveGate, beforeCycleWait: releaseHeld, resolved })
      try {
        await withStageInstance({ ...instanced, host: drive.host, connection: drive.connection }, measured((driven, afterStep) => runCommandsOverSsh({ stored, afterStep, connection: drive.connection, host: drive.host, target: driven, rebuilt, dir, runDir, result, materialized, clock, signal, candidateEntries: check.entries, keep, continueFrom, runId, onDriveWait })))
      } finally {
        await drive.release()
      }
    }

    // 3. The candidate must still BE the revision. A command that edits a
    // source file and a later one that tests the edited file would otherwise
    // certify content nobody reviewed. Files a command adds (build output) are
    // recorded and tolerated; a modified, re-moded or deleted candidate path —
    // or a path the candidate deleted that reappeared — invalidates the
    // evidence. Verified locally by re-fingerprinting, remotely by listing.
    const afterEntries = target.kind === 'local'
      ? (await fingerprint(rebuilt, prepared ? { clock } : { baseCommit, baseline, clock })).entries
      : materialized.remoteEntries
    if (afterEntries) {
      const drift = compareCandidate(check.entries, afterEntries)
      materialized.afterCommands = { modified: drift.modified.length, deleted: drift.deleted.length, reappeared: drift.reappeared.length, added: drift.added.length }
      const bad = [...drift.modified, ...drift.deleted, ...drift.reappeared]
      if (bad.length) {
        result.result = 'unavailable'
        result.error = `commands changed the candidate (${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''}); the evidence is not bound to the revision`
      }
    } else if (target.kind === 'ssh' && result.result === 'passed') {
      result.result = 'unavailable'
      result.error = 'the remote candidate could not be verified after the commands; the evidence is not bound to the revision'
    }
    // The listing is evidence, kept beside the logs rather than in the result:
    // thousands of entries per check made run.json megabytes, and run.json is
    // rewritten every few seconds during a turn and served whole to the page.
    if (materialized.remoteEntries) await externalise(materialized, dir)
  } catch (error) {
    result.error = error.name === 'AbortError' ? 'cancelled' : error.message
    result.result = 'unavailable'
    if (error.code === 'INSTANCE_POOL_FULL') result.instancePoolFull = true
    if (error.code === 'MEMORY_PRESSURE') result.retrySkipped = { reason: 'memory-pressure' }
    if (error.code === 'HELD_INSTANCE_NOT_REMOVED') {
      result.cycleWait = { removal: result.cycleWaitRemoval ?? { passed: false } }
      result.retrySkipped = { reason: 'held-instance-not-removed' }
    }
  } finally {
    // However the drive ended: what failed or was cut short is voided, and then the claims go.
    if (stored) await stored.conclude().catch((error) => { result.stored = { ...result.stored, error: error.message } })
    // A composed tree (prepared) was never registered: only its directory goes, no Git command touches the repository.
    // The reconstruction's removal writes the repository that owns the workspace: asked again, without waiting. A cycle
    // that snapshots it refuses at once, and the registration is left for a later prune (only the directory goes): never
    // removed without a ticket, and never a wait that would hold what the drive left on staging (a kept smoke instance,
    // the run's stage instance) through the cycle (reconstruction-wait-keeps-smoke-instance).
    if (prepared) await fs.rm(rebuilt, { recursive: true, force: true }).catch(() => {})
    else {
      let ticket = null
      let gated = true
      if (writeGate) {
        try { ticket = await writeGate([await ownerRepository()], { noWait: true }) } catch (error) { gated = false; result.reconstructionLeft = { reason: error.message, ...(error.cycleId ? { cycleId: error.cycleId } : {}) } }
      }
      try {
        if (gated) await discardReconstruction({ dir: rebuilt, workspacePath, gitDir })
        else await fs.rm(rebuilt, { recursive: true, force: true }).catch(() => {})
      } finally {
        ticket?.release()
      }
    }
  }
  return finish()
}

/**
 * A diagnostic variant: the author's patch on the verified rebuild, and that
 * tree's fingerprint, or null with `result.refused` saying why nothing runs. Only
 * this temporary directory ever holds the patch. Git refuses a path that escapes
 * the tree, enters `.git` or passes through a link, and a patch adding what the
 * revision already holds, which is how diagnostic code left in the candidate reads.
 */
async function applyVariant ({ rebuilt, patchFile, revisionPrint, result, baseCommit, baseline, clock, signal }) {
  const refuse = (code, detail) => { result.refused = { code, detail }; result.error = detail; return null }
  const git = (...args) => runProcess({ command: 'git', args: ['-C', rebuilt, ...args], signal })
  const applied = await git('apply', '--binary', '--whitespace=nowarn', patchFile)
  if (applied.cancelled) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
  if (applied.code !== 0) return refuse('patch-does-not-apply', `the patch does not apply to the revision: ${applied.stderr.trim().slice(0, 1000)}`)
  const after = await fingerprint(rebuilt, { baseCommit, baseline, clock })
  if (after.fingerprint === revisionPrint) return refuse('no-op', 'the patch leaves the revision as it is, so a drive would only repeat the revision\'s own check')
  const listed = await git('apply', '--numstat', patchFile)
  result.variant = { fingerprint: after.fingerprint, files: listed.stdout.split(NL).filter(Boolean).map((l) => l.split('\t').slice(2).join('\t')).slice(0, 200) }
  return after
}

/** The patch for this revision, written into the check directory for the record. */
async function buildPatch ({ workspacePath, baseCommit, baseline, fingerprint: fp, revision, runDir, dir, gitDir = null }) {
  const receipt = await worktreeDiffDelivery.deliver({
    action: 'worktree-diff', revision, fingerprint: fp, baseCommit, baseline, workspacePath, runDir: dir, gitDir
  }).catch(async (error) => {
    // deliver() expects an artifacts/ directory; create it and retry once.
    await fs.mkdir(path.join(dir, 'artifacts'), { recursive: true })
    return worktreeDiffDelivery.deliver({ action: 'worktree-diff', revision, fingerprint: fp, baseCommit, baseline, workspacePath, runDir: dir, gitDir })
  })
  if (receipt.reconstruction && receipt.reconstruction.verified !== true) {
    throw new Error(`the candidate's patch does not reconstruct: ${receipt.reconstruction.detail ?? 'unverified'}`)
  }
  return { file: path.join(dir, receipt.artifactRef), patchHash: receipt.patchHash ?? null }
}

async function nextIndex (checksDir) {
  let names = []
  try { names = await fs.readdir(checksDir) } catch { return 1 }
  const numbers = names.map((n) => Number(n)).filter(Number.isInteger)
  return numbers.length ? Math.max(...numbers) + 1 : 1
}

/*
 * After a required command failed, a later command runs only when it declares
 * `needs` (an empty list: independent) and every need — plus the service it
 * joins — ran and passed. Without `needs` it is skipped, as before; every skip
 * is recorded in `result.skipped` with its reason. A failed command marked
 * `ownFailureContinues` that exited on its own does not count as that failure
 * (runCommandSet): what follows it runs. A service that did not meet its
 * started marker takes down what declares it (`needs`, `join`) even when the
 * service itself is optional: those commands would only fail on what it never wrote.
 */
export function skipReason (command, ran, failed) {
  if (!failed) {
    const notStarted = [...(command.needs ?? []), ...(command.join ? [command.join] : [])].find((id) => { const c = ran.find((r) => r.id === id); return c?.startedMarker && !c.passed })
    return notStarted ? `needs ${notStarted}, which failed` : null
  }
  if (!Array.isArray(command.needs)) return 'an earlier required command failed'
  const needs = [...new Set([...command.needs, ...(command.join ? [command.join] : [])])]
  const unmet = needs.find((id) => ran.find((c) => c.id === id)?.passed !== true)
  return unmet ? `needs ${unmet}, which ${ran.some((c) => c.id === unmet) ? 'failed' : 'did not run'}` : null
}
