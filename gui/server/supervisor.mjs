import { createPathOverlap } from './runtime/path-overlap.mjs'
import { projectsRoot } from './project-path.mjs'
import crypto from 'node:crypto'
import path from 'node:path'
import { resumeRun, worktreeDiffDelivery } from './runtime/launch.mjs'
import { runGitStoreDir } from './runtime/git-store.mjs'
import { fencePolicy } from './runtime/confinement-policy.mjs'
import { hostPlatform } from './runtime/platform.mjs'
import { createAvailabilityStore } from './runtime/failure.mjs'
import { freezeClassifyPart } from './supervisor/freeze-classify.mjs'
import { freezePart } from './supervisor/freeze.mjs'
import { admissionPart } from './supervisor/admission.mjs'
import { startPart } from './supervisor/start.mjs'
import { readinessPart } from './supervisor/readiness.mjs'
import { drivePart } from './supervisor/drive.mjs'
import { answerPart } from './supervisor/answer.mjs'
import { autoReconcilePart } from './supervisor/auto-reconcile.mjs'
import { inquiriesPart } from './supervisor/inquiries.mjs'
import { cleanupPart } from './supervisor/cleanup.mjs'
import { stopPart } from './supervisor/stop.mjs'
import { finalizePart } from './supervisor/finalize.mjs'
import { reconcilePart } from './supervisor/reconcile.mjs'
import { livePart } from './supervisor/live.mjs'
import { chatPart } from './supervisor/chat.mjs'
export { LIVE_STATUSES } from './supervisor/basics.mjs'
export { workspaceDisposition, supportedActions } from './supervisor/actions.mjs'

/*
 * Owns the lifecycle of running playbooks.
 *
 * Three things this module exists to get right:
 *
 *  - A run is durable and stoppable BEFORE it spends anything. Preflight probes
 *    at model depth, which costs a call per model; doing that outside a run would
 *    leave a window with money going out and nothing to inspect or interrupt.
 *  - Ownership is reconstructed at startup. A run persisted as live whose owner
 *    is gone is not "already stopped" — its true state is unknown, and unknown
 *    means recovery-required, not resolved.
 *  - Handing the issue back and destroying the candidate are separate acts. The
 *    git provider's release is a force-remove; a blocked run that never delivered
 *    holds the only copy of what was written.
 */

const PROJECTS_DIR = projectsRoot()
const HARNESS_DIR = process.env.DEVPANEL_HARNESS_DIR ??
  path.resolve(process.cwd(), '..', 'harness')

/*
 * Preflight probes at model depth, which costs a call per model. That spending
 * is authorised by the act of starting a run — a person pressed a button that
 * says so — but authorised is not unbounded, so the calls are still counted
 * against a ceiling. Diagnostics keep their own, stricter opt-in.
 */
const MAX_PROBE_INVOCATIONS = Number(process.env.DEVPANEL_MAX_PROBE_INVOCATIONS ?? 8)

/** How long a shutdown waits for runs to settle before it stops waiting. */
const SHUTDOWN_GRACE_MS = Number(process.env.DEVPANEL_SHUTDOWN_GRACE_MS ?? 10_000)

export function createSupervisor ({
  issues,
  emit = null,
  harnessDir = HARNESS_DIR,
  projectsDir = PROJECTS_DIR,
  maxProbeInvocations = MAX_PROBE_INVOCATIONS,
  shutdownGraceMs = SHUTDOWN_GRACE_MS,
  // How soon an automatic reconcile's undecided state is tried again after a failed read or a held lock.
  reconcileRetryMs = 2000,
  configRoot = process.env.DEVPANEL_CONFIG_ROOT,
  // Advisory decisions (docs/decisions.md), both absent unless the server wires
  // them: the Triage pre-gate (decisions/pregate.mjs) and the reclassifier of
  // `runtime` failures (decisions/failure-advisor.mjs).
  pregate = null,
  failureAdvisor = null,
  // The consult panel (consult/consult.mjs): asked by a run before a person is. Optional: without it runs ask as before.
  consult = null,
  // The top-level supervisor's admission of a run's newly recorded non-approving review round
  // ({project, issueId, runId, rows} => {state}); without it runs record rounds and wake nobody.
  onReviewRounds = null,
  // Host-wide memory of exhausted models, beside the issues. One file for every
  // project: a quota burnt by one run is a quota burnt for all of them.
  availabilityFile = path.join(issues.ISSUES_DIR ?? process.env.DEVPANEL_ISSUES_DIR ?? '.', '.availability.json'),
  // The host's OS probes (platform.mjs): lock liveness and the cleanup proof.
  platform = hostPlatform(),
  // How finalize and reconcile load the run they deliver (launch.mjs resumeRun); a test hands in its own
  // to hold one between admission and delivery while a full verification freeze begins.
  resumeEngine = resumeRun,
  // How long a start, resume, recovery or inquiry action waits behind the project's admission lock
  // (another start, or an issue being archived, restored or deleted) before it is refused, retryably.
  admissionWaitMs = 60000,
  // Seams for tests only (deleteRun's wait behind the issue's step lock).
  seams = {},
  // The host's seat fence policy (confinement-policy.mjs), read to tell a contained writing run from one the
  // full verification freezes whole (run-exclusivity.mjs wholeFreeze); injected by tests.
  seatFencePolicy = (p) => fencePolicy({ platform: p }),
  // Where a run's base snapshot is written (runtime/git-store.mjs): a start during a cycle needs one (original AC7).
  gitStoreOf = (project, snapshot) => runGitStoreDir(project, snapshot, { root: issues.ISSUES_DIR })
} = {}) {
  // What this function shares with its parts (./supervisor/): parameters first, then its own state and functions,
  // then each part's (installed before the return). A part reads all of it as `sup.name`.
  const sup = {
    issues, emit, harnessDir, projectsDir, maxProbeInvocations, shutdownGraceMs, reconcileRetryMs, configRoot, pregate, failureAdvisor, consult,
    onReviewRounds, platform, resumeEngine, admissionWaitMs, seams, seatFencePolicy, gitStoreOf
  }
  const availability = createAvailabilityStore(availabilityFile)
  const pathOverlap = createPathOverlap({ listProjects: () => issues.listProjects(), listIssues: (project) => issues.listIssues(project) })
  /** Runs this process is driving, keyed by issue. At most one per issue. */
  const active = new Map()
  /** Reservations in flight, so a double-click cannot become two runs. */
  const starting = new Set()
  sup.shuttingDown = false
  /** Names this process on the markers its runs write: any other owner's marker was left by an earlier server. */
  const instanceId = crypto.randomUUID()
  /** Automatic reconcile markers already attempted: one attempt per marker, whatever a failed write left on disk. */
  const attemptedReconciles = new Set()

  const key = (project, issueId) => `${project}/${issueId}`
  /** An issue, or a full verification run home (issues.getRunHolder); fakes without homes read issues only. */
  const holderOf = (project, issueId) => (issues.getRunHolder ?? issues.getIssue)(project, issueId)
  const homesOf = async (project) => (issues.listRunHomes ? issues.listRunHomes(project).catch(() => []) : [])
  /**
   * Every holder of runs beside the issues: the Deployment homes and the cycle homes (issues.listCycleHomes). Only for
   * finding or settling live runs (reconcile, liveAgents); a cycle home's run delivers and releases nothing, so
   * exclusivity, coverage and release readers keep to homesOf.
   */
  const holdersOf = async (project) => [...await homesOf(project), ...(issues.listCycleHomes ? await issues.listCycleHomes(project).catch(() => []) : [])]

  Object.assign(sup, { availability, pathOverlap, active, starting, instanceId, attemptedReconciles, key, holderOf, homesOf, holdersOf })
  Object.assign(sup,
    freezeClassifyPart(sup), freezePart(sup), admissionPart(sup), startPart(sup), readinessPart(sup), drivePart(sup), answerPart(sup),
    autoReconcilePart(sup), inquiriesPart(sup), cleanupPart(sup), stopPart(sup), finalizePart(sup), reconcilePart(sup), livePart(sup),
    chatPart(sup)
  )
  const {
    gates, wholeOf, startsConfined, frozenFor, freezeAdmission, thawAdmission, busy, freezeCandidates, busyActions, writeGateFor, releaseIdle,
    start, setEngineRunner, checkoutHolder, freezeHolds, moduleLockReading, startRecords, modulesCoverage, answer, inspectIntegrity, setAfterEnd, setAutoStartGate,
    inquiryStatus, closeInquiry, reopenInquiry, acknowledgeCleanup, proveCleanup, pauseRun, stop, finalize, abandon, deleteRun, markLanded,
    reconcile, resumeInterrupted, liveAgents, shutdown, isActive, liveCheckSince, settle, packInquiry, chatHistory, instructCoordinator,
    askCoordinatorQuestion
  } = sup

  return { setAutoStartGate, setAfterEnd, setEngineRunner, freezeCandidates, liveCheckSince, pathOverlap, chatHistory, acknowledgeCleanup, proveCleanup, instructCoordinator, askCoordinator: askCoordinatorQuestion, inquiryStatus, closeInquiry, reopenInquiry, packInquiry, start, answer, pause: pauseRun, resume: args => answer({ ...args, resume: true }), recover: args => answer({ ...args, recover: true }), resolveIntegrity: ({ disposition, expectedStateHash, reason, ...args }) => answer({ ...args, integrity: { disposition, expectedStateHash, reason } }), inspectIntegrity, retryInput: args => answer({ ...args, retryInput: true }), refreshChecks: args => answer({ ...args, refreshChecks: true }), continueRun: args => answer({ ...args, continueRun: true }), acceptCheckResult: ({ failures, reason, revision, authority = 'operator', ...args }) => answer({ ...args, acceptCheck: { failures, reason, revision, authority } }), finalize, reconcileDelivery: args => finalize({ ...args, reconcile: true }), stop, abandon, deleteRun, markLanded, isActive, checkoutHolder, freezeHolds, settle, reconcile, resumeInterrupted, shutdown, liveAgents, active, availability, deliveryActions: worktreeDiffDelivery.actions, freeze: freezeAdmission, thaw: thawAdmission, frozen: () => sup.freeze, frozenFor, wholeOf, startsConfined: () => startsConfined(), busy, busyActions, releaseIdle, gates, cycleGateFor: (record) => gates.gateFor(record), writeGateFor, moduleLockReading, startRecords, modulesCoverage }
}
