// Engine part: closure: delivery of a closed candidate (closeOn's steps, sharing its `c`): in place,
// nothing to deliver, or through the delivery provider with its revalidation and record.
import path from 'node:path'
import { fingerprint, gitIdentity, candidateProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'

/** The `run.delivery` record of a provider delivery, before its verdict. */
export function deliveryRecord ({ action, current, after, receipt, reconstruction, failure, candidate }) {
  return {
    action,
    revision: current,
    revalidated: after.fingerprint === current,
    // Lets a later reader rule this delivery out for a path without opening its patch (staging-coverage.mjs).
    changedPaths: (after.entries ?? []).filter((e) => e.status !== 'unchanged').map((e) => e.path),
    completedAt: null,
    artifactRef: receipt?.artifactRef ?? null,
    bytes: receipt?.bytes ?? null,
    // The digest of the bytes the receipt wrote and verified (launch.mjs), from the same buffer:
    // what the start preview's patch link proves a retained artifact against (retained-work.mjs).
    patchHash: receipt?.patchHash ?? null,
    reconstruction,
    ...(action === 'apply-to-source' ? { application: receipt?.application ?? null } : {}),
    ...(action === 'apply-to-source' && receipt?.sourceTiming ? { sourceTiming: receipt.sourceTiming } : {}),
    // A three-way merge with edits in the source (source-merge.mjs): what merged, what conflicted, the merged tree.
    ...(receipt?.application?.merged ? { merged: receipt.application.merged.map(({ path: p, hunks, identical, applied }) => ({ path: p, hunks, ...(identical ? { identical } : {}), ...(applied === false ? { applied } : {}) })) } : {}),
    ...(receipt?.application?.conflicts ? { conflicts: receipt.application.conflicts } : {}),
    ...(receipt?.application?.mergedFrom ? { mergedFrom: receipt.application.mergedFrom, mergeCheck: receipt.application.mergeCheck ?? null } : {}),
    // What a reconciliation merged: the approved revision, its base, the source it was merged onto.
    ...(candidate ? { reconciliation: (({ n, from, mergeBase, sourceBase, merged, appended, noDrive }) => ({ n, from, mergeBase, sourceBase, merged, appended, ...(noDrive ? { noDrive } : {}) }))(candidate.reconciliation) } : {}),
    repository: receipt?.repository ?? null,
    branch: receipt?.branch ?? null,
    commit: receipt?.commit ?? null,
    error: failure?.message ?? null
  }
}

export class EngineClosureDelivery {
  /** An in-place run: the candidate is the project checkout, so delivery is the record of what changed. */
  async deliverInPlace ({ conditions, current, fresh }) {
    // The candidate already is the project checkout: there is nothing to hand
    // off. What is recorded is what changed, so the run says what it did.
    conditions.deliveryCompleted = true
    this.run.delivery = { action: 'in-place', revision: current, revalidated: true, completedAt: this.clock.iso(), artifactRef: null, bytes: null, reconstruction: null, repository: null, branch: null, commit: null, error: null, path: this.run.workspace.path, changedPaths: (fresh?.entries ?? []).filter((e) => e.status !== 'unchanged').map((e) => e.path),
      // An in-place run has no patch: what it left, in a patch's terms, so a staging release can be compared with it (staging-coverage.mjs).
      content: await Promise.all((fresh?.entries ?? []).filter((e) => e.status !== 'unchanged').map(async (e) => {
        const id = e.status === 'deleted' ? null : await gitIdentity(path.join(this.run.workspace.path, e.path))
        return { path: e.path, post: id ? { blob: id.sha1, mode: id.mode } : null, ...(e.status === 'added' ? { pre: null } : {}) }
      })) }
  }

  /** A strategy that delivers nothing. */
  deliverNothing ({ conditions, current }) {
    // Nothing leaves the run: the deliverable is what the steps recorded.
    conditions.deliveryCompleted = true
    this.run.delivery = { action: 'none', revision: current, revalidated: true, completedAt: this.clock.iso(), artifactRef: null, bytes: null, reconstruction: null, error: null }
  }

  /** The delivery provider's action, the candidate read again after it, and its verdict into `c` and `run.delivery`. */
  async deliverCandidate (c) {
    const { candidate, ws, baseline, current, fresh, conditions } = c
    const action = this.snapshot.completion.delivery.action
    let receipt = null
    let failure = null
    await this.assertJournal()
    try {
      receipt = await this.deliveryProvider.deliver({
        action,
        label: `devpanel: ${this.run.issue?.name ?? this.run.issue?.id ?? 'issue'} (run ${this.runId})`,
        revision: current,
        fingerprint: fresh,
        baseCommit: ws.baseCommit,
        baseline,
        workspacePath: ws.path,
        workspace: ws,
        runDir: store.runDir(this.issuePath, this.runId),
        clock: this.clock,
        // A write into a repository the full verification snapshots waits for its thaw (cycle-gates.mjs).
        hooks: { cycleGate: this.writeGate('delivery') }
      })
    } catch (error) {
      failure = error
    }

    // Revalidate after the delivery action: integration may have changed the
    // candidate, and an approval for the pre-delivery content would not apply.
    const after = await fingerprint(ws.path, {
    projection: candidateProjection(ws),
      baseCommit: ws.baseCommit,
      baseline,
      clock: this.clock
    })

    const reconstruction = receipt?.reconstruction ?? null
    const record = deliveryRecord({ action, current, after, receipt, reconstruction, failure, candidate })

    if (failure) {
      c.blockedReason = 'delivery-failed'
    } else if (after.fingerprint !== current) {
      c.blockedReason = 'candidate-changed-during-delivery'
    } else if (reconstruction && reconstruction.verified !== true) {
      // The artifact exists but does not rebuild the candidate. Marking that
      // complete would license deleting the only faithful copy — the worktree.
      c.blockedReason = 'delivery-unverifiable'
    } else if (action === 'apply-to-source' && (reconstruction?.verified !== true ||
      reconstruction.fingerprint !== current || receipt?.application?.verified !== true ||
      // Applied beside foreign drift (source-delivery.mjs `composed`) or merged
      // with edits in the source (`mergedFrom`), the
      // checkout's fingerprint is not the revision's: there the per-path proof
      // recorded by the application stands in for the whole-tree equality.
      receipt.application.revision !== current ||
      (receipt.application.fingerprint !== current && !((receipt.application.composed || receipt.application.mergedFrom) && receipt.application.state === 'complete')) ||
      receipt.application.path !== this.run.workspace.source?.path)) {
      c.blockedReason = 'source-delivery-blocked'
      record.error = receipt?.application?.error ?? 'Source application did not verify the approved revision at the bound destination.'
    } else {
      conditions.deliveryCompleted = true
      record.completedAt = this.clock.iso()
      // The tested modules' stored results, into the source that now holds them (stored-drive.mjs).
      if (action === 'apply-to-source') {
        const results = await this.writeStoredResults(current).catch((error) => ({ written: [], skipped: [], error: error.message }))
        if (results) record.moduleResults = results
      }
    }
    this.run.delivery = record
  }
}
