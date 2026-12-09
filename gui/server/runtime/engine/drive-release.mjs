// Engine part: the steps of drive (drive.mjs) that release before a release operator's turn, and what the
// confirmation of a release recovers first. A step returns 'break' for drive to act on, or nothing to go on.
import { executeRelease } from '../release.mjs'
import { fullVerificationDrive } from '../full-verification-drive.mjs'
import { issuesRoot } from '../../project-path.mjs'
import path from 'node:path'
import * as store from '../store.mjs'
import { releaseAssessmentAccepted } from './plan-artifacts.mjs'
import { uuid } from './basics.mjs'

export class EngineDriveRelease {
  /** A staging or deployment run's release before its release operator, and a full verification run's drive. */
  async driveReleaseOperator (next) {
    if (this.snapshot.tactic && ['staging','deployment'].includes(this.snapshot.tactic) && next.step.id === 'investigate-release-operator') {
      const preparation=this.activeSteps().filter(s=>s.stepId==='investigate-release-plan').at(-1)
      const prepared=preparation && this.outputs[preparation.number]
      if(!releaseAssessmentAccepted(prepared)) {
        this.run.status='blocked';this.run.blockedReason='release-preparation-unresolved';this.run.outcome='unresolved';await this.persist();return 'break'
      }
      // No release mutation starts once the full verification closed admission.
      if (await this.pauseAtBoundary()) return 'break'
      this.run.release = await executeRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),workspace:this.run.workspace,snapshot:this.snapshot,signal:this.controller.signal,coverage:this.releaseCoverage?args=>this.releaseCoverage({...args,snapshotAt:this.run.startedAt}):null,onUpdate:async state=>{this.run.release=structuredClone(state);await this.persist({type:'release-command',command:state.commands.at(-1)?.id,status:state.commands.at(-1)?.status})},verifySource:async()=>{
        if(!await this.beginIntegrity('release-operator',{invocationId:`release-${uuid()}`}))throw new Error('release source integrity changed')
      }})
      await this.persist({type:'release-operation',status:this.run.release.status})
      if (this.run.release.status !== 'completed') {
        this.run.status='blocked';this.run.blockedReason=`release-${this.run.release.status}`;this.run.outcome='unresolved';await this.persist();return 'break'
      }
      // A full verification run: the project's full tier on this snapshot, judged
      // against the previous green cycle, before anyone assesses the release. Once per run.
      if (this.snapshot.fullVerification && !this.run.fullVerification?.check) {
        const drive = this.fullVerificationDrive ?? fullVerificationDrive
        const check = await this.whileChecking(() => drive({ target: this.snapshot.fullVerification.target, workspace: this.run.workspace, runDir: store.runDir(this.issuePath, this.runId), runId: this.runId,
          project: this.run.issue.project, stage: this.snapshot.infrastructure?.staging?.id ?? null, verificationDir: this.verificationDir ?? path.join(issuesRoot(), '.verification'),
          clock: this.clock, signal: this.controller.signal, platform: this.platform, onDriveWait: (wait) => this.noteDriveWait(wait),
          // The cycle's own stage drive connects to the host the cycle pinned at its freeze (cycle-gates.mjs).
          resolved: this.cycleGate?.pinned?.(this.snapshot.fullVerification.target?.ssh?.hostRef) ?? null }))
        this.run.fullVerification = { ...(this.run.fullVerification ?? {}), check }
        await this.persist({ type: 'full-verification-check', result: check.result?.result ?? null, gating: check.gating, baseline: check.baseline })
        if (check.gating !== 'passed') {
          // The stage keeps what was released, for people to look at: no restore.
          this.run.status = 'blocked'; this.run.blockedReason = 'full-verification-checks-failed'; this.run.outcome = 'unresolved'; this.run.endedAt = this.clock.iso()
          await this.persist({ type: 'blocked', reason: 'full-verification-checks-failed' })
          return 'break'
        }
      }
    }
  }

  /** The production half of a staging-then-production run, behind its staging gate. */
  async driveProductionRelease (next) {
    // staging-then-production: production only after this run's staging release
    // completed and every staging assessment accepted it. Anything less recovers
    // staging and ends the run; production is never touched.
    // A replay after a crash reaches here again: the receipt on disk is returned
    // (an interrupted one as recovery-required), never a second production release.
    if (this.snapshot.tactic === 'deployment' && next.step.id === 'investigate-production-operator' && this.run.productionRelease?.status !== 'completed') {
      if (!this.run.release?.gate?.passed) {
        const assessments=this.releaseAssessments('staging')
        const passed=this.run.release?.status==='completed' && assessments.length>0 && assessments.every(s=>releaseAssessmentAccepted(this.outputs[s.number]))
        if (!passed) {
          await this.recoverUnacceptedRelease('Staging did not pass its release assessments; production was not touched')
          this.run.status='blocked';this.run.blockedReason='release-staging-not-passed';this.run.outcome='unresolved';await this.persist();return 'break'
        }
        this.run.release={...this.run.release,gate:{passed:true,at:this.clock.iso(),assessments:assessments.map(s=>s.number)}}
        await this.persist({type:'release-gate',passed:true})
      }
      this.run.productionRelease = await executeRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),workspace:this.run.workspace,snapshot:this.snapshot,signal:this.controller.signal,stage:'production',onUpdate:async state=>{this.run.productionRelease=structuredClone(state);await this.persist({type:'release-command',stage:'production',command:state.commands.at(-1)?.id,status:state.commands.at(-1)?.status})},verifySource:async()=>{
        if(!await this.beginIntegrity('release-operator',{invocationId:`release-${uuid()}`}))throw new Error('release source integrity changed')
      }})
      await this.persist({type:'release-operation',stage:'production',status:this.run.productionRelease.status})
      if (this.run.productionRelease.status !== 'completed') {
        this.run.status='blocked';this.run.blockedReason=`release-production-${this.run.productionRelease.status}`;this.run.outcome='unresolved';await this.persist();return 'break'
      }
    }
  }

  /** Before the confirmation of a completed release: a release its verifiers did not accept is recovered. */
  async recoverBeforeConfirm (next) {
    if (next.step.id === 'confirm' && (this.run.productionRelease?.status === 'completed' || (this.run.release?.status === 'completed' && !this.run.release.gate?.passed))) {
      const concerns=this.releaseAssessments(this.run.productionRelease ? 'production' : 'all').filter(s=>!releaseAssessmentAccepted(this.outputs[s.number]))
      if (concerns.length) await this.recoverUnacceptedRelease('Release verifiers reported unresolved concerns')
    }
  }
}
