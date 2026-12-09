// Engine part: the run's own stage instance and what a modules drive leaves on the run record.
import { discardInstance } from '../checks.mjs'
import { tierTarget, continuationPlan } from '../baseline-cache.mjs'
import { namedFailuresOf } from '../targeted-tier.mjs'
import { undeclaredModulesReason } from '../modules-tier.mjs'
import { gateReason, gatingResult, inconclusiveBase } from '../baseline-failures.mjs'
import { targetKeyOf } from './basics.mjs'

export class EngineStageInstance {
  /**
   * What a drive did with a stage instance (checks.mjs `result.stageInstance`), kept on
   * `run.stageInstances`: one entry per instance created, with its create, start and ready
   * times, how many drives it served and how it ended. The run's end adds the destroy
   * (the supervisor, stage-instances.mjs), so the record names every instance the run
   * ever had on a staging host.
   *
   * Returns what other runs' dependency syncs did to the run's instances in these drives
   * (`run.stageDisturbances`), for the caller to announce.
   */
  noteStageInstance (check) {
    const disturbances = []
    for (const drive of [...(check?.attempts ?? []), check]) {
      const used = drive?.stageInstance
      if (!used) continue
      // A sync that ran is the run's to answer for: the drive reverts it as it ends (`settled`), and the
      // supervisor tries again at the run's end when that failed (sync-records.mjs).
      const sync = used.dependencySync
      const settled = sync?.reverted ? { settled: sync.reverted } : {}
      if (sync?.outcome === 'earlier') {
        const earlier = (this.run.dependencySyncs ?? []).findLast((d) => d.name === used.name && !d.settled?.passed)
        if (earlier) Object.assign(earlier, settled)
      } else if (sync && sync.outcome !== 'not-changed') (this.run.dependencySyncs ??= []).push({ name: used.name, host: used.host, at: drive.at ?? this.clock.iso(), dir: drive.dir ?? null, files: sync.files, durationMs: sync.durationMs, outcome: sync.outcome, reason: sync.reason, ...settled })
      // Told: another run's sync or revert stopped this run's instance during the drive, or since its last one.
      const by = [...(used.replaced?.by ?? []).map((d) => ({ ...d, when: 'before-drive' })), ...(used.disturbedBy ?? []).map((d) => ({ ...d, when: 'during-drive' })),
        ...(used.foreignSync?.by ?? []).map((d) => ({ ...d, event: 'standing', when: 'at-create' }))]
      if (by.length) {
        const disturbance = { name: used.name, host: used.host, at: drive.at ?? this.clock.iso(), dir: drive.dir ?? null, result: drive.result, environmental: Boolean(drive.environmental), by }
        ;(this.run.stageDisturbances ??= []).push(disturbance)
        disturbances.push(disturbance)
      }
      const list = (this.run.stageInstances ??= [])
      let entry = list.findLast((i) => i.name === used.name && !i.destroyed)
      if (used.fresh && used.state !== 'not-created' && used.created !== false) {
        // The stage creates nothing over an existing root: an earlier instance of this name that no
        // record saw destroyed (its owning process died) was removed before this one was made.
        if (entry) entry.destroyed = used.replaced ?? { reason: 'owner-gone', at: drive.at ?? this.clock.iso(), passed: true }
        entry = { name: used.name, root: used.root, host: used.host, slot: used.slot, createdAt: drive.at ?? this.clock.iso(), dir: drive.dir ?? null,
          ...(used.slotWaitMs ? { slotWaitMs: used.slotWaitMs } : {}), createMs: used.createMs ?? null, startMs: used.startMs ?? null, ...(used.startWaitMs ? { startWaitMs: used.startWaitMs } : {}), readyMs: used.readyMs ?? null, drives: 0 }
        list.push(entry)
      }
      if (!entry) continue
      entry.drives++
      if (used.destroyed) entry.destroyed = used.destroyed
    }
    return disturbances
  }

  /**
   * A Boilerplate project that declares no modules tier: the revision's check is
   * unavailable, saying why, with nothing driven. Coding playbooks never fall back
   * to the smoke/full drive (docs/project-infrastructure.md "The modules tier").
   */
  async recordUndeclaredModules ({ configured, current, step }) {
    const at = this.clock.iso()
    const error = undeclaredModulesReason(this.run.issue?.project)
    const result = { revision: current, result: 'unavailable', target: configured.kind ?? null, tier: 'modules', at, durationMs: 0, materialization: null, commands: [], error, dir: null, undeclared: true }
    this.run.checkResults.push({ ...result, step: step?.number ?? null })
    ;(this.run.checkHistory ??= []).push({ revision: current, tier: 'modules', result: 'unavailable', gating: 'unavailable', at, step: step?.number ?? null, afterApproval: this.run.approvals.some((a) => a.revision === current), dir: null, runs: [] })
    await this.persist({ type: 'checks', revision: current, tier: 'modules', result: 'unavailable', commands: 0, undeclared: true })
  }

  /** A full drive that failed where the targeted tier passed on the same bytes: what the tier's trade-off is measured by. */
  async recordTargetedMiss (full, revision) {
    if (gatingResult(full, this.run) !== 'failed' || inconclusiveBase(full, this.run)) return
    const targeted = (this.run.checkHistory ?? []).filter((h) => h.revision === revision && h.tier === 'targeted' && h.gating === 'passed').at(-1)
    if (!targeted) return
    const miss = { revision, at: this.clock.iso(),
      targeted: { dir: targeted.dir, at: targeted.at, result: targeted.result, gating: targeted.gating, tests: targeted.targeted?.tests ?? [],
        ...(targeted.targeted?.scenarios?.length ? { scenarios: targeted.targeted.scenarios } : {}) },
      full: { dir: full.dir, at: full.at, result: full.result, gating: 'failed', reason: gateReason(full, this.run), failures: namedFailuresOf(full) } }
    ;(this.run.targetedMisses ??= []).push(miss)
    await this.persist({ type: 'targeted-missed', ...miss })
  }

  /**
   * What one tier's drive does about a kept instance: a smoke may keep its own
   * (`keep`), a full drive continues the one kept for it (`continueFrom`) or says
   * why it runs from scratch (`refused`). Only what the panel can tell here is
   * decided here; the rest is proved on the staging host (checks.mjs).
   */
  async instanceDecision ({ configured, level, target, force, overrideTarget, current, stale }) {
    if (level === 'targeted' || level === 'modules') return {}
    const plan = continuationPlan(configured)
    if (!plan) return {}
    if (level === 'smoke') return !force && !overrideTarget && !plan.refusal ? { keep: { seconds: plan.keepSeconds } } : {}
    const refuse = (reason, detail = null) => ({ refused: { continued: false, reason, detail } })
    if (force || overrideTarget || this.run.checkRefresh) { await this.discardKeptInstance('refresh'); return refuse('refresh', 'Refresh checks always runs from scratch') }
    if (plan.refusal) return refuse(plan.refusal)
    if (stale) return refuse('revision-changed', 'the instance was kept for another revision')
    const kept = this.run.keptInstance
    if (!kept) {
      const smoke = this.run.checkResults.filter((c) => c.revision === current && c.tier === 'smoke').at(-1)
      if (!smoke && this.run.checkResults.some((c) => c.revision === current && c.tier === 'targeted')) return refuse('smoke-not-kept', 'this revision ran the targeted tier instead of its smoke')
      if (smoke?.attempts?.length) return refuse('smoke-retried', 'its smoke needed a retry, so this drive proves its commands again')
      const discarded = (this.run.discardedInstances ?? []).filter((d) => d.revision === current).at(-1)
      return refuse('smoke-not-kept', smoke?.instanceNotKept ?? (discarded ? `it was discarded: ${discarded.reason}` : smoke ? `its smoke was ${smoke.result}` : 'this revision has no smoke result'))
    }
    if (kept.targetKey !== targetKeyOf(tierTarget(configured, 'smoke'))) { await this.discardKeptInstance('target-changed'); return refuse('target-changed', 'the smoke was driven under another definition') }
    const smoke = this.run.checkResults.find((c) => c.dir === kept.smokeDir)
    if (!smoke) { await this.discardKeptInstance('smoke-record-missing'); return refuse('unreadable', `no record of the smoke in ${kept.smokeDir}`) }
    // Cleared before the claim changes anything on the host: from here it is this drive's.
    this.run.keptInstance = null
    await this.persist()
    return { continueFrom: { instance: kept, smoke, plan } }
  }

  /** Remove the kept instance, when nothing will continue it. Its failure decides nothing: the expiry timer stays armed. */
  async discardKeptInstance (reason) {
    const kept = this.run.keptInstance
    if (!kept) return
    this.run.keptInstance = null
    await this.discardInstanceRecord(kept, reason)
  }

  async discardInstanceRecord (kept, reason) {
    // On the record before the removal is tried, and off it only once it is confirmed: a failed removal stays
    // visible to every later drive, which tries it again before it may wait for a full verification.
    const pending = { kind: 'kept-smoke', instance: kept, reason, since: this.clock.iso(), lastError: null }
    ;(this.run.pendingRemovals ??= []).push(pending)
    await this.persist()
    const outcome = await discardInstance({ target: this.run.checkRefresh?.target ?? this.snapshot.checks.target, instance: kept })
    if (outcome.passed) this.run.pendingRemovals = this.run.pendingRemovals.filter((e) => e !== pending)
    else pending.lastError = outcome.error ?? outcome.stderr ?? 'not removed'
    const record = { remoteDir: kept.remoteDir, revision: kept.revision, reason, at: this.clock.iso(), ...outcome }
    ;(this.run.discardedInstances ??= []).push(record)
    await this.persist({ type: 'instance-discarded', ...record })
  }
}
