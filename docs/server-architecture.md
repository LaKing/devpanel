# Server architecture (`gui/server/`)

Detailed module reference for the devpanel server (`gui/server/`).
For the high-level repository map, commands, and invariants, see [`CLAUDE.md`](../CLAUDE.md).

- `index.js` — Express + socket.io over TLS, bearer-token or verified reverse-proxy basic-auth login (`auth.mjs`, `proxy-user.mjs`), or on a local single-user install
  (`DEVPANEL_AUTH=local`, loopback only) same-origin loopback requests (`local-login.mjs`), staleness banner
  (`staleness.mjs`), mounts issues, runs, supervisor and top-supervisor routes (the route files are `index/*.mjs`,
  see "Module parts" in `CLAUDE.md`).
- `issues.js` — directory-backed issue/step storage. Identity is the directory name, not `issue.json`.
  `openedBy` (`opened-by.mjs`) records who opened an issue as `{user, host, from}`. `user@host` is the proxy login or the name given
  in the panel at the machine it connected from, or `supervisor`/`engine` at the panel host. `from` names the source
  issue and run for a follow-up, split, inquiry proposal or finding. Older issues derive it from their own record
  (`derived: true`) and are never rewritten.
  Step numbers continue from the highest existing step. Attachments are always served as octet-stream downloads.
- `config/load.mjs` — filesystem + schema only, never spawns. Produces one immutable resolved playbook
  (participants, effective settings after narrowing, prompt paths + hashes, budgets, contributing file hashes).
  `config/preflight.mjs` probes installed harnesses with an injectable `probe`; probe results are untrusted
  input validated against `harness-capabilities.schema.json`. Use `assertLaunchable(await preflight(...))`,
  never hand-test the `launchReady` field. `config/run-options.mjs` allow-lists per-launch overrides.
- `runtime/engine.mjs` — the phase interpreter. The next turn is *derived by replaying recorded steps*, never
  read from a stored cursor, so a crash between persisting a step and advancing is harmless. Expressions in
  strategy YAML (`when:` / `until:`) are evaluated by a deliberately tiny evaluator (`&&`, `!`, `==`), never code.
  Every item in a step's `context` list is appended verbatim to the prompt (all of them for coordinator-authored
  prompts, the un-rendered ones for templates), together with the output contract's definition and the run's
  scratch directory. A repair turn quotes the validator's error. Occupied reviewers of one consensus round run
  concurrently, and a revision's checks run beside its reviews (a failed check vetoes the round via
  `run.checkHistory`), or for `timing: approved` targets (staging test drives by default) only after approval or when every substantial finding awaits the check, plus, for a target without a modules or smoke tier, the revision of the last allowed round when any finding awaits the check (no re-review; the next round is told the result);
  a target with `tiers.smoke` does both: the smoke tier on every revision beside the reviews (a failure returns the
  author; no full drive for those bytes, unless the last allowed round's audit holds an `awaitsCheck` finding, which gets the drive before the loop exhausts), the full drive once on the approved revision, and closure, the confirmation
  and refresh-checks count only the full drive (records and events carry `tier`; none means full); an SSH full drive continues its smoke's proved running instance, executing only the commands the smoke did not run (`continuedFrom`), else runs from scratch and says why (`continuation`; `continuationPlan`, execution-contract.md "Reviews");
  a target with `tiers.targeted` runs named selftests (a command template, plus what always runs with it) instead of the smoke on a repair revision whose failing tests the previous drive or an open finding's `failingTests` names, its audit waiting for the result; it never counts for closure, and a full failure after its pass is on `run.targetedMisses` (`runtime/targeted-tier.mjs`);
  on a Boilerplate project (one with `infrastructure`) every playbook that records revisions checks with the modules tier (`testDrive.modules`, `infrastructure.mjs` `modulesTarget`, `runtime/modules-tier.mjs`) instead of smoke/full: beside the reviews (or, with `testDrive.modules.timing: approved`, only when the round's reviews, at the moment the engine decides to launch, all approve or hold only `awaitsCheck` substantial findings; a drive for an all-`awaitsCheck` round approves nothing and the re-review may still reject the revision; on the undisturbed path a round whose reviews hold a substantial finding of their own waits for no drive and that revision is not driven; in the last round only a final round with mixed findings (an ordinary blocker and at least one finding that awaits the drive) records `driveNotRun.reason: rejected-round`; a final round with only ordinary blockers starts no drive and records no `driveNotRun`, while recovery may drive a restored rejected revision once more, which approves nothing and discards no blocker or failed drive; module locks still taken per revision; strategies the gate cannot serve refused at resolution, R0–R7 `approvedModulesShapeErrors`; a round reads only its own recording's drive, so a restored or delivery-returned revision is driven again; `modulesTiming` on config:check, preview, readiness and the start dialog; execution-contract.md "Modules timing approved"), lint of the changed .mjs/.vue files, load into the stage instance, restart, ready, the `selftest` CLI per affected module (triage list ∪ modules of the changed paths; core directories, the root with `rootFilter`; one command per filter, or one for all when the template holds `{{filters}}`), browser runs when declared; a test that fails on its own exit does not stop the others, so `checks.latest.modules.failed` names every failing module of the drive, and what failed in the previous drive runs first; no base drive or baseline, a failed test blocks; each revision records `modules: {changed, checksums}` (per-module sha256 from the fingerprint's entries) and `affectedModules` (`unlisted` told to the auditor); a modules drive holds its staging host whole (`drive-slots.mjs` admission lock) in base-instance mode, where the commands name one fixed instance; with `modules.instance` the run has a stage instance of its own (`runtime/instance-drive.mjs`, `runtime/stage-instances.mjs`: named from the run id, `{{instance}}`/`{{instanceName}}` in the commands; the first drive runs create, lint, start, ready, tests, later ones load and restart on it; an instance a drive leaves in doubt is destroyed and the retry creates one; create's `unavailableExitCodes` make the check `unavailable`, unless the revision itself changed a dependency manifest and the tier declares `instance.syncDependencies`: then that command installs them on the whole stage (`runtime/dependency-sync.mjs`, a wait excused from the wall clock; `stageInstance.dependencySync`, `run.dependencySyncs`), create runs again, and the drive that synced destroys its instance and runs the `revert` as it ends (`dependencySync.reverted`), so the stage is back on its deployed set before another run creates an instance; a sync still standing (a failed revert, a drive cut short) is reverted at the run's end or pause, delivered or not, at its deletion, and for a dead owner at the panel's start (`runtime/sync-records.mjs`: `sync-<owner>.json` names the run, the deviating manifests and the state, read by readiness `stagingSyncs`); another run's create refused while such a sync stands waits for its revert, or is `unavailable` and environmental when nobody answers for it; a sync or revert is a line of the host's `syncs.jsonl`, so a drive another run's sync stopped is `unavailable` and environmental (`result.environmental`), driven once more whatever `retryFailed` says, and a held instance stopped since its last drive is replaced (`stage-dependencies-replaced`; `run.stageDisturbances`, `stage-instance-disturbed`); start's `busyExitCodes` and a host at `testDrive.maxInstances` are waits excused from the wall clock, start's `staleExitCodes` destroy and create the instance again in the same drive; such a drive takes no drive slot; destroyed at every run end and at a pause by the supervisor, and for a dead owner at the panel's start, never for a live or unknown one; `result.stageInstance`, `run.stageInstances`; execution-contract.md "A stage instance per run"); undeclared, the check is `unavailable` (execution-contract.md "The modules tier");
  a failed check is retried on the same revision (`retryFailed`, default 1; a later pass is `flaky`), unless an earlier revision already reproduced the failure (`retrySkipped`, `runtime/selftest-retry.mjs`) or a modules drive failed in its tests alone (`failedInTests`: no second drive; only a failed lint/load/restart/ready, timeout or ssh is retried); a modules drive gated only by an unreadable selftest report is `inconclusive` (`checks-inconclusive`, no author round), and one that ran no test command at all is named `testedNothing` in the gate, closure and explanation, which preview and readiness warn of beforehand (`modulesCoverage`, `runtime/modules-coverage.mjs`: the issue's newest recorded change set or expected paths through `driveFilters`; `unknown` without evidence); a single-seat (Prompt) run's failed check or check-answerable `completed: false` returns to the seat at most twice (`engine.workerReturn`, `run.workerReturns`, execution-contract.md "The single seat"), and Prompt delivers `apply-to-source`; a triage `firstHandoff` is recorded as the round-0 brief without a second turn; all
  engine writes go through one queue. See "Reviews" and "Operator pause and resume" in execution-contract.md.
- `runtime/triage-sizing.mjs` + `auto-start.mjs` + `start-admission.mjs` — two-seat triage sizing: the triage's
  `investigate` and `investigate-2` steps are `concurrent: true` (consecutive single-step phases batched like a
  consensus round, `reviewBatch`); the disposition effect waits for both seats and records
  `reportDisposition.sizing` (`minor` only when both say minor, modules unioned, most restrictive `autonomy`,
  `recommendedPlaybook` prompt | plan-and-implement), persisted as `issue.json` `sizing` keyed by run and frozen
  into later windows (`window.sizing`, the `sizing` context ref). A triage with `runOptions.autoStart` (out of
  the configHash) that closes autonomous starts the recommendation after `announceEnd`, through `startAdmission`
  (open dependencies, report trust; shared with the supervisor's `start_run`), the supervisor's start gate when it
  launched the triage, and `start()`; recorded once in `runs/<id>/auto-start.json`
  (execution-contract.md "Triage sizing and autoStart").
- `runtime/structured-output.mjs` — finds the JSON object in a response with a string-aware scanner (never a
  regex), prefers fenced objects, falls back to bare ones, rejects several *different* compliant objects as
  ambiguous, and classifies every rejection (`no-structured-output`, `contract-violation`, `ambiguous-output`).
  Validation is compiled from the snapshot's `contracts` (keyed by hash), never from the live schema files.
- Live output: adapters forward every raw stdout/stderr chunk via `observe.onOutput`; the engine appends them to
  `runs/<run-id>/live/<invocationId>.jsonl` and emits `run:event {type:'live'}` only after the write. A chunk carries `prev`
  (the seq of the entry before it in the file). It goes only to the sockets in that invocation's room (`live:subscribe` /
  `live:unsubscribe`, acked; at most 64 per socket; `server/live-rooms.mjs`); the supervisor's `supervisor:live` is sent the
  same way, and every other event stays broadcast. Served by `GET …/runs/:runId/live/:invocationId?after=<seq>`, the
  full rest as before. Viewers ask for bounded pages: `limit`/`tail`/`before`, at most 1000 entries and 512 KiB;
  an oversized entry is `sliced` and read in parts with `entry`+`offset` (`store.readLiveView`). Rendered by
  `src/components/LiveOutput.vue` and `RunTerminal.vue`.
  Through `src/live-stream.js` they subscribe only while shown and in flight.
  `src/live-follow.js` keeps one cursor shared by socket chunks and HTTP pages. A join generation means a rejoin
  always reads again. The window is bounded, with *Load earlier* to read older output.
- Revisions: the engine records `step.revision` after a `recordsRevision` turn; the author only echoes
  `basedOnRevision` (the revision it was told, or null). A wrong echo is a protocol failure. Per-turn `usage` is
  on the step with provider categories; `tokens` is the provider total, cache included for Anthropic.
- Plan references: `plan.current` (latest plan-stage author artifact) and `plan.approved` (the one the approving
  audit examined, with `approvedByStep`). `steps.plan.response` is only the first draft; do not use it in contexts.
- `runtime/store.mjs` — durable run state under `<issue>/runs/<run-id>/` (`run.json`, `resolved-playbook.json`
  with embedded prompt *bytes*, `outputs/NNN.json`, `artifacts/`, `events.jsonl`). Writes are write-then-rename,
  and state is persisted *before* the socket event is emitted.
- `runtime/launch.mjs` — run reservation, git-worktree provisioning by base policy (`workspace.base`: `head`
  refuses a dirty checkout, `working-tree` snapshots the checkout into a commit under `refs/devpanel/base/`
  — content-addressed: no run id in the message and HEAD's date, so an unchanged checkout repeats its base commit —,
  `{commit}` is explicit; recorded on `run.workspace.base`), a run-owned `scratch/` dir, preflight
  recording, ownership release, worktree-diff delivery.
  `runOptions.isolation: in-place` (the start dialog's checkbox) skips isolation: the workspace is the project
  checkout, delivery is recorded as `in-place`, checks are skipped and the checkout is never removed. Delivery stages exactly the fingerprint's changed paths,
  into a throwaway index seeded from the base commit (never the worktree's own index), diffs against the
  persisted base commit with `--binary`, rejects a patch whose touched paths differ from the fingerprint's change
  set, then rebuilds the candidate in a temp worktree and compares fingerprints; a mismatch blocks with
  `delivery-unverifiable` and keeps the worktree.
  `runtime/lock.mjs` — run lock and step-allocation lock carrying pid/boot-id/start-time;
  recovery must prove the previous owner is dead, not merely old. A failed or unreadable probe is `unknown`,
  never taken over (the supervisor labels such a run `owner-unknown`; execution-contract.md "Locking").
- `runtime/platform.mjs` — every host OS probe, in one module: boot and process identity, tagged-process
  inspection, mount discovery, and what the host cannot do (`run.host = describe()`). Linux is the former
  `/proc` code verbatim; darwin uses sysctl and ps (start times to the second; its `ps -E` reap scan is
  not proved: a listing that parses complete counts as complete with `mechanism: 'unproved'`,
  anything short of that is `structural` and only an acknowledgement settles it). Injectable (`platformFor(id, { exec, readFile, … })`);
  imports only node builtins, so runProcess can use it.
- `runtime/integrate.mjs` — operator-approved merge of a `commit` delivery into the project's integration branch:
  bound to the delivered revision, refused when the candidate's repository is not the declared source repository
  or the target is checked out dirty; conflicts abort and are recorded. `commit` delivery lives in `launch.mjs`.
- `runtime/source-delivery.mjs` — default delivery for Implementation, Plan and implement and Refactoring:
  apply the verified patch to the bound development checkout, under a repository lock, without committing
  or staging. Destination fingerprint verification gates resolution. `worktree-diff` remains selectable.
  Changed materialized-symlink paths are refused; drift on the patch's own paths is merged three-way (`runtime/source-merge.mjs`, owner routes too: `delivery.merged`, `delivery.conflicts` with their lines, `delivery.mergedFrom`, `mergeCheck` saying no check ran on the merged bytes) and only a conflict leaves the patch for manual application, reconcile or a rerun, drift elsewhere is applied beside (`application.composed`), and the next run of the
  issue starts from the undelivered approved patch (`runtime/carry-forward.mjs`, `workspace.seed`). Finalize uses destination/base fingerprints for recovery, retaining the worktree until verified.
  `runtime/apply-artifact.mjs` offers explicit application of completed retained patches, including old runs.
  `runtime/patch-check.mjs` answers, read-only and per owning checkout (following symlinked collections, C-quoted
  `ß.*` paths included), whether a run's patch would `git apply` now; the issue page (`PatchCheck.vue`) asks on every view.
- `runtime/checks.mjs` — the check runner: rebuilds the candidate from base + patch into a temp worktree,
  requires its fingerprint to equal the revision, runs the target's commands (`local`, or `ssh` with an archive
  whose hash is verified on arrival) with per-command logs under `runs/<id>/checks/<n>/`. The engine calls it once
  per revision after a `recordsRevision` step. Every command of every drive of a run gets `DEVPANEL_RUN_ID`, and a required command declaring
  `reportsUnavailable` ends the drive `unavailable` with the reason of its `devpanel-unavailable: <reason>` line (docs/project-infrastructure.md "One application snapshot per run"). A command marked `report: selftest` (an older spelling with a site
  prefix, `<site>-selftest`, is read the same) has its selftest report read by `baseline-failures.mjs`: a failed test whose name the
  base's report lacks, or a report that cannot be compared while failures are listed, makes `gatingResult` `failed`
  (`baselineComparison.selftest`); inherited failures never block, and the byte rules for failed commands are unchanged.
  `runtime/selftest-history.mjs`: each drive leaves a line in `issues/<project>/.selftest-history/`, and a test that passed
  and failed on one tree (`treeIdentity`, `targetKey`), or failed as new on revisions proved not to touch its module in 2 other
  issues, within 14 days, is `unstable`: its failure is in `selftest.unstable`, not `newFailures`, and does not gate, reported as
  ignored; each auditor who has not read such a drive re-reviews once per drive (`recheckDrive`; a reconcile's from inside the reconcile, `engine.noticeAuditors`),
  with no author turn; 5 consecutive passes expire it; `classifyUnstable: false` opts a project out (execution-contract.md "Unstable selftests").
  `runtime/baseline-cache.mjs`: a target's `baselineCache` reuses each tier's base drive across runs from
  `issues/<project>/.baselines/<key>/` only on an exact key (base commit, tier target hash, `files` content hashes on the
  target, the `environment` command's output hash); a component that cannot be read means no lookup and no store, and a baseline the run already holds is reused for a
  later revision only under the same identity (`identityKey`, set only on a hit or a drive whose identity read the same
  before and after); a hit
  is copied into the run's `checks/base-*` and verified against the entry's manifest (`baselineChecks[].reused`,
  `baselineComparison.reused`; otherwise `baselineChecks[].cache`); stored only when the identity read before and
  after the drive agree; pruned by `maxAgeDays`/`maxEntries`. A project may also keep a read-only npm seed on its
  staging host (a privileged command fills it from the deployed instance's lockfiles; prepare copies it into the private
  home): docs/project-infrastructure.md "Tiers", "Baseline cache", "The npm seed". `workspace.tooling` (allowLiveCheckout, allowedRoots) is stated in
  prompts and enforced by the adapters where possible (Claude permission deny rules and `--add-dir`; Codex
  `--sandbox workspace-write`); Bash is not path-fenceable and the adapters say so.
  A project's own tooling (`workspace.tooling.mounts` / `commands`, projects/<id>.yaml only, refused in a strategy or
  playbook; `runtime/tooling-mounts.mjs`, `runtime/tooling-commands.mjs`): each source is bound READ-ONLY at a
  worktree-relative target in every seat fence (claude, codex, gemini), proved before launch; the engine makes the
  target an empty directory without following a link out of the worktree. A missing source is recorded `missing` at
  resolution (never a config error; `config:check --project` warns) and refuses that project's seat turns naming it.
  Targets are left out of the snapshot, every fingerprint (`workspaceProjection`) and the patch. So are the stubs of the CLI's Bash sandbox (`workspace.fenceStubs`: read-only empty files at listed config paths, removed at each turn's end, docs/source-integrity.md). Declared commands are
  given to authors, auditors and the coordinator only as `cd <cwd> && /run/devpanel/tooling/offline sh -c '<run>'`
  (`harness/tooling/offline`: a fresh network namespace, no `--`; where that cannot start (Codex's sandbox) the
  runtime's own denial is accepted only when proved before the command — a seccomp filter and EPERM creating TCP/UDP
  sockets, IPv4 and IPv6, checked by `/usr/bin/python3 -I -S` with every variable unset and `LD_*` dropped before anything runs, proof
  only on exit 0 plus a per-call nonce —, which refuses
  loopback too; where neither holds (a Claude seat's Bash sandbox lets a command make no namespace) the wrapper installs
  its own seccomp filter refusing every `socket()` and runs itself once more, the same proof deciding; otherwise exit 125 = isolation unavailable, NOT run, no
  fallback; once isolation is decided it also measures whether a Node child's output can be read here, `child output unobservable` on stderr and `step.childOutput` when not, execution-contract.md "Tooling policy"), and "could not run" for a listed command must quote the attempt. Gemini seats have no shell and are
  told so. The panel's own project mounts `gui/node_modules` and `gui/.browser` (the browser suite builds into scratch,
  served through `DEVPANEL_DIST_DIR`); an application can mount its own formatter module for
  `harness/tooling/prettier-check.mjs`, which calls that formatter handler and compares. `npm run live -- --tooling --project <id>` is the paid proof.
  Candidate code execution is confined (0e, `runtime/remote-check-process.mjs`): local commands run inside the
  seat fence with an allow-listed environment (`local-enforced`); an SSH test drive whose commands all declare
  `kind: candidate | privileged` runs each candidate command as the unit user in its own transient unit inside a
  bubblewrap allow-list (candidate dir, read-only /usr /etc /sys, empty home plus `testDrive.confinement` paths;
  `network`, `service` (with `startedMarker`, started only when the unit is active and that file exists, within `startedTimeoutSeconds`), `join` = nsenter into the running service's fence, `unprivilegedPorts`) and each
  privileged one with the candidate masked; the launch bookkeeping lives in `<candidate>.control`; two engine
  probes decide `result.confinement.level` (`remote-enforced`, else `remote-unconfined` — labelled, never refused).
  The unit user and home are the project's `testDrive.confinement`, else the host settings'; there is no built-in
  account. See docs/project-infrastructure.md "Confined test drives".
- `runtime/diagnostic-drive.mjs` — an author's `authorArtifact.diagnosticDrive` (`{reason, patch, tier?}`): the check target once on the revision
  plus a patch in its scratch directory, applied only to the drive's temporary rebuild (`runChecks`' `variant`). Recorded in `run.diagnosticDrives` with no
  `revision` key, so no approval, gate, closure, baseline or selftest history reads it; the author gets the result in a further turn of the step and round
  (`step.diagnosticOf`), and every later seat's prompt says it was diagnostic. At most 3 per run, each at most once (`interrupted` after a crash). execution-contract.md "Diagnostic drives".
- `runtime/working-tree.mjs` — what `git add -A` would make of the untracked tree, used by BOTH the launch
  condition and the `working-tree` snapshot so a reading cannot be more permissive than the build: a nested
  repository is `gitlink:<HEAD>`, an unreadable file or special file BLOCKS (`UNREADABLE_WORKTREE`), a
  vanished path is re-read once then reported as `MOVING_WORKTREE`. It also holds how the launch path reads git: an
  output only counted or hashed is streamed (`streamGit`, `statusCounts`), a listing that must be held is bounded
  (`gitRead`, `GIT_OUTPUT_LIMIT`, 256 MiB, gate and provisioning alike) and over the limit refuses `GIT_OUTPUT_LIMIT`.
- `runtime/fingerprint.mjs` — revision identity: sha256 over the full content set including explicit deletions;
  file mode is the executable bit only (what a Git patch can rebuild), and the `rule` is recorded on the revision.
  Approvals, checks and closure all bind to a fingerprint; any change invalidates them. A rule change is not a
  change: closure re-fingerprints under the recorded rule and, if that reproduces the approved revision, re-expresses
  it under the current rule with approvals carried (`migratedFrom`).
- A run blocked at delivery (`delivery-unverifiable`, `delivery-failed`, `delivery-unavailable`,
  `candidate-changed-during-delivery`) offers `finalize`: `engine.finalize()` re-evaluates closure from the retained
  worktree under the same conditions; it completes only what was already approved.
- A code run blocked at closure (`closure-conditions-unmet`, `refreshed-checks-failed`) offers `continue`
  (**Continue playbook**, `engine.continueRun`, supervisor `continue_run`): an operator decision step
  `<phase>:continue` carrying the instruction, the closure record and the issue notes added since the run began;
  replay counts the loop's last round as not passed and runs one more, then confirms again. Resume would only
  replay to the same closure. No round before the decision ends the reopened loop (one can read as passing in
  hindsight, after Refresh checks). Also offered where a delivery return went unanswered and the run reads
  `candidate-changed-since-approval` (`unansweredDeliveryReturn`, run-control.mjs).
- Accept check result (`engine.acceptCheckResult`, supervisor `accept_check_result_run`): named failures of the latest full check on an
  approved revision stop blocking it, recorded on `run.closure.acceptedCheckRisk` only once every other condition but delivery is met (a
  missing confirmation is asked for first; `run.checkAcceptanceRequest` accepts nothing). `verificationLevel` stays `review-only`; delivery
  and reconcile are the normal ones, and a failure nobody named is refused. execution-contract.md "Accepting a check result and delivering".
- The engine returns an unmet confirmation itself (`engine.returnToReview`): the confirmation classifies each unmet
  criterion (`criteria[].unmet`; unclassified is a contract violation). When only the confirmation failed and every
  unmet criterion is `missing-work`/`missing-evidence`, an `implementation`/`plan-and-implement` run records an
  `automatic` decision step `<phase>:return` (actor `engine`) carrying blocking `closure-<id>` findings, replayed like
  Continue; later audits give each a `priorFindings` disposition. At most 2 per run (`run.closureReturns`); otherwise,
  or for an operator matter, it blocks as before with `closure.notReturned`. The confirm step has `access: checks`
  (read-only `checks/` + `evidence/` inside a proved fence) and always gets the check's gating and baseline comparison.
- A delivery conflict goes back to the author (`engine.returnFromDelivery`, `runtime/delivery-return.mjs`): an `apply-to-source`
  delivery refused for text conflicts only moves the run's base to the source as it is (B′, as reconcile builds it;
  `workspace.baseCommit`, `baseline.json`, HEAD and index, integrity checkpoint), makes the worktree the approved change on it
  with the conflicts as markers, and records an `automatic` decision step `<phase>:return` (`decision.deliveryReturn`) quoting
  them, replayed like any return (review loop or single seat). The reconciled revision is checked, reviewed (the auditor gets
  the diff since the engine's merge), confirmed and delivered with nothing carried. At most 2 per run (`run.deliveryReturns`);
  the move is journaled (`run.pendingDeliveryReturn`) and redone after a crash, else `delivery-return-interrupted`. A text conflict
  under a materialized link is returned too: the markers go into the link's copy (the conflict names its `link`) and the reconciled
  revision is delivered through the owner's checkout. A non-text conflict, a changed materialized link itself (replaced or retargeted,
  checked again around the merge), changed owner selection (`selection-rules-changed`), any other refusal, an unreadable reconcile policy or the bound block as before with
  `closure.deliveryNotReturned`; conflicts only on declared append paths stay the automatic reconcile's. A `finalize` of a run
  left blocked at such a conflict returns it the same way and the supervisor drives the run on (`supervisor.finalize`: blocked time
  excused from the wall clock, the released module locks owed).
- Checks-only stops: an approved revision whose check failed and that the author answers unchanged ends the loop as
  `checks-failed-unchanged`; that, or `rounds-exhausted` with every auditor approving the latest revision and its check
  not passing (`checksOnlyBlock`, run-control.mjs), offers `refresh-checks` to rerun the checks on the candidate.
- `runtime/process.mjs` — spawning with cancellation that terminates the whole process group and awaits
  confirmed termination before reporting. A reaped command's escaped descendants are found by their
  `DEVPANEL_REAP_TAG` (`leftovers.scan`: complete | incomplete | unavailable | not-requested); a turn whose
  scan is not complete blocks `cleanup-unproved` until a proof or a recorded operator acknowledgement, and an
  in-place run's open entries bar the project checkout (`runtime/cleanup-barrier.mjs`, execution-contract.md
  "Escaped descendants"). `runtime/command.mjs` resolves CLI binaries
  (`DEVPANEL_CLAUDE_BIN` / `DEVPANEL_CODEX_BIN`, PATH, then `~/.local/bin`).
- `project-actions.mjs` — operator scripts on the live checkout: every project with a `checkpoint.sh` gets a `checkpoint`
  action (an installation's own script, typically version, commit, publish), `projects/<id>.yaml` `actions` add or replace. One
  operation per project at a time, recorded under `issues/<project>/.actions/<id>/` with output appended before
  its `project:action` socket event. Operators run these from the project page or with
  `project-action-cli.mjs`; the top-level supervisor has no action for them. See `docs/project-infrastructure.md`.
- `full-verification-run.mjs` — the Full verification playbook: the cycle as one run (supervisor.mjs `launchEngineProgram`,
  `setEngineRunner`), held on the issue it was started from, or, from an entrance (`startEntrance`: the button's
  `POST /api/verification/start`, answering 202 with the `run`; the delivery check where it is configured),
  in the day's cycle home `issues/<project>/.verification-<date>-cycle/` (`issues.js` `ensureCycleHome`, `listCycleHomes`;
  never an issue; read by `getRunHolder`, the issue GET, and the startup reconcile and `liveAgents` through supervisor.mjs
  `holdersOf`, while coverage, delivery and release readers keep to `listRunHomes`). One Full verification run at a time
  (`admit`, 409 `FULL_VERIFICATION_RUNNING`). The cycle record names the run (`record.run`, `trigger`: `hand`, `deliveries`
  or `playbook`; older records may say `supervisor`), and the run mirrors it into `run.cycleRun` (status and a timeline of the five phases), which the
  run list, run detail, explanation and the issue page read. The preview and the first phase carry the change list read now
  and what the freeze would pause (`supervisor.freezeCandidates`). Live output is the verification output feed with
  `cycle=<id>`. Stop interrupts the cycle (`interruption.reason: stopped`); a shutdown does not. A runner that fails after the start interrupts the cycle with the run (stopped by `engine`) and reads failed only once the cycle settled. Reconcile settles a run left
  live as cancelled, and `recover()` here mirrors what the cycle's `recover()` left. `GET /api/projects/:project/verification-runs`
  links each scope project to it. docs/tactical-playbooks.md "Full verification cycles".
- `verification-output.mjs` — what a full verification's drives print, for the Full verification page (`/verification`, in the drawer; `VerificationView.vue`,
  `CycleOutput.vue`): `GET /api/verification/output` lists the commands of one entry's drive and returns one command's text from a byte offset, so the page
  follows a running command like a terminal. A running command has `<id>.live` in its check directory: `runtime/checks.mjs` `runOne` appends every command's
  output there as it arrives (any drive, a run's too) and removes it once `<id>.log` and `<id>.stdout` are written, which stay the evidence. Read-only.
- `playbook-seats.mjs` — the Playbooks page (`/playbooks`, `PlaybooksView.vue`; `GET /api/playbook-seats`, `PUT /api/playbook-seats/:id`): every
  playbook's seats (each role of its strategy with the model and effort bound to it) and an operator's edit of those defaults. The edit is validated
  in memory by the schema and by `resolvePlaybook` (only what the edit itself breaks is refused), then written as the installation's own copy
  `<host-config>/playbooks/<file>` with only `participants` changed and comments kept, never into the tracked catalogue; a copy equal to the tracked
  file is removed, `drift` marks one that differs outside its seats, and `playbooks/.history.jsonl` records who changed what. Later starts only; a new
  configHash. The top-level supervisor has no such action. docs/host-config.md "Precedence". The page also lists the consult panel as
  *Consultation* (`consultation-seats.mjs`; id `consultation`, `kind: consultation`): its three optional seats are edited the same way, the edit written
  as `<host-config>/consult/panel.yaml` with only `seats` changed; the shared file editing is `seat-edit.mjs`.
- `consult/` — the consult panel (docs/consult.md): a question that would go to a person goes first to its senior
  models, one to three seats that are not run seats (defaults: Fable 5.2 and GPT-6.2 Astra at medium, the third empty; seated on the
  Playbooks page as *Consultation*, `consultation-seats.mjs`, and per consult through a request's `seats`). Each reads the project's live checkout,
  its related projects, the issue's folder and the asking run's worktree read-only, as the adapters' read seat inside a
  proved fence (`roots.mjs`; credentials masked with the fence's `masks`; no fence, no consult), and answers with a
  validated opinion (`consult-opinion.schema.json`: verdict answer | owner, an option key, conditions, evidence,
  confidence, and always an `ownerBrief`). `rule.mjs` decides mechanically, with the same authority for any number of occupied seats: `resolved` when every seat asked names the same option
  with no low confidence (one seat: its own answer; of three, the third is the tie-breaker, asked blind only when the first two differ), and after the
  last round by majority (`dissent` names who chose otherwise; an `owner` verdict is never outvoted); one more round showing each the others' opinions (`other` answers become `alt-<n>` options),
  else `escalated` with the brief for a person, or `unavailable`. `consult.mjs` records everything under
  `<caller>/consults/<id>/` before returning (same key, question and mode = one consult, replayed from the record) and
  puts each seat turn on the spending ledger. `engine.consultFirst` asks it before an owner-hold or `owner-gate` /
  `requirement-conflict` pause: resolved becomes a decision step through `engine.recordDecision` (actor `consult panel
  (…)`, `decision.consult`), otherwise the pause carries `pause.consult` and `pause.brief`; `authorization` gets the
  wording only (mode `brief`); a `technical` operatorRequest never pauses (the panel's answer, or what each said, is the
  decision). `owner-questions.mjs` consults a triage's `needs-owner-input` questions after the run's end and, all
  resolved, answers through `owner-input.mjs` once per issue. The top-level supervisor has `consult` (result as a
  `consult-result` event) and must give `ask_operator` a `kind`: `reserved` (worded by the panel) or `undecided` (with
  the consultId of a consult that did not settle it). It grants no capability. `npm run consult` asks from the command line.
- `decisions/` — advisory decision provider (TypeSafe Jev by default, or the OpenAI Decisions API when `decisions/active.yaml`
  selects it; `advisor.mjs` builds the client from the provider's `kind`, transport shared in `http.mjs`), never a harness or seat and never an authority for
  approval or closure. Typed questions (`noul`/`choice`/`score`) are validated before sending, and answers are
  checked against what was asked. Each ask is recorded (answered or unavailable) under the caller's directory
  BEFORE it returns, so a replay never asks again. It is priced on the ledger (`subject: 'decision'`), and
  `confidentAnswer()` is the only thing a caller may branch on. All callers go through `advisor.mjs` (the real
  client, the top-level supervisor's ledger, nothing asked without either). `pregate.mjs` asks before a Triage start
  and a confident close/needs-input HOLDS it (`PREGATE_HOLD`); only an operator confirms a proposal or overrides with a
  reason. `wake-filter.mjs` holds routine supervisor events (failures, pauses, unresolved endings, `review-rounds` never), and issue-list changes
  outside the operator's declared `state.campaign` or confidently judged outside the mission with no timer, merged per project, until the next wake; one that cannot be placed wakes.
  `failure-advisor.mjs` may turn a `runtime` failure into `transient`/`rate-limit`, never `quota`/`auth`.
  `GET /api/decisions/triage-shadow` reports agreement. The issue page's Assess bar (`AssessBar.vue`) asks the pre-gate questions of the provider (default) or of any verified roster model at any of its efforts (`decisions/model-oracle.mjs`: one tool-free CLI turn, answers checked by `checkAnswers`, recorded as provider `model:<id>` with the provider's threshold, under the same ledger, admission and availability holds). The provider is on the Model availability page as
  `decision:<id>` in the same store: hold/clear/test there, a rejected key or rate limit holds it. See `docs/decisions.md`.
- `runtime/coordinator-chat.mjs` — the operator's chat with a run's coordinator (`CoordinatorChat.vue`, `GET/POST
  …/runs/:runId/chat`). A question is answered in a tool-free FORK of the coordinator's native session (adapters'
  `fork: true`) and changes nothing. An instruction is delivered verbatim in the next turn of every seat (coordinator,
  author, each auditor), attached at the launch under the chat lock, and recorded on each step that carried it
  (`step.instructions` with the step's `role`); a fresh session gets all of them, a re-invoked turn replays its own
  snapshot (`p.turnInstructions`, `selectInstructions`). Both are in `runs/<id>/chat.jsonl` (not run state).
  Adapters request thinking or reasoning summaries so the panel can show a turn's reasoning. See execution-contract.md
  "The operator can ask the coordinator, and instruct it".
  The top-level supervisor has the same split (docs/top-level-supervisor.md "Instruct, ask, and its questions to the
  operator"). Its chat is Instruct, and `ask` forks its session. Its calls stream to `issues/.supervisor/live/`
  (`supervisor:live`). `ask_operator` records questions that appear in Needs attention and on the issue page, and
  their answers arrive as `operator-answer` events.
- `inquiry.mjs` + `issues.createInquiry` — supervisor inquiries (Phase 4): a technical question stored as an issue
  with `kind: "inquiry"`, answered by an analysis run with `runOptions.inquiry: true` frozen in the snapshot, which
  publishes nothing (findings stay `reportDisposition.proposals`; `create_issue … fromInquiry` turns one into an issue,
  once). State rows from the latest run; answered inquiries pack themselves once settled, others need close (with a
  reason) or acknowledge, bound to the latest run; a closure is terminal until reopened. Start, answer/resume/recover,
  finalize, close/acknowledge/reopen and packing take the durable `issues/<project>/.admission.lock`. Inquiries stay out
  of UI issue lists, Needs attention, priorities and dispositions, never out of admission or accounting.
  See docs/top-level-supervisor.md "Inquiries".
- `broker/` + `harness/mcp-devpanel.mjs` — the broker (Phase 3): when the run's infrastructure declares an environment
  `database`, each seat with tools gets a per-turn MCP server (`inspect_environment`, `db_query`) over a per-turn Unix
  socket; token bound to run/invocation/seat, grants checked per call (staging by declaration, production by an
  operator grant in `<issue>/grants.json`), allow-list query grammar, caps, evidence in `runs/<id>/evidence/broker/`
  before the result returns. A database declared with `socket: { path }` listens on no network: each query reaches it through an
  SSH socket forward over the environment's own `ssh`, opened after the grant check and closed with the query
  (`broker/socket-forward.mjs`); the driver is the optional dependency `mongodb`. docs/project-infrastructure.md "Brokered database access".
- `supervisor.mjs` — issue-run lifecycle: one live run per issue, durable and stoppable before it spends,
  ownership reconstructed at startup (a live run with a dead owner is `recovery-required`, not stopped).
  `runtime/source-repository.mjs` proves the source checkout readable in `start()` — after the project and
  playbook resolve, before `reserveRun()` and paid preflight — so both panel and supervisor starts share it.
  `UNSAFE_REPOSITORY`, `EMPTY_REPOSITORY`, `NOT_A_REPOSITORY` and `UNREADABLE_REPOSITORY` are refused with the
  remedy; there is no run yet, so the classification (`class: 'environment'`, `started: false`,
  `retryable: false`) is on the rejected start, not on `run.failure`. Cleanliness stays the base policy's call:
  `launch-preconditions.mjs` reads that policy (clean base under `head`, escaping tracked symlinks under
  `reject`) before reservation too, so a doomed start is refused before paid preflight; provisioning re-checks.
  `shutdown()` records a pending pause as a pause and any other stopped run as `cancelled` with `stoppedBy: 'service-shutdown'`;
  `resumeInterrupted()` resumes those at the next start (host settings `resumeAfterShutdown`, default on; execution-contract.md "Operator pause and resume").
  `resolvableBy` is capability, never permission. The supervisor has no direct checkout command, and source
  delivery requires a usable base; a repository fault therefore becomes an issue rather than an improvised command. Project actions are an
  operator capability on the project page. An action may declare `effect: commit-checkout` (`projects/<id>.yaml`
  or a `# DEVPANEL effect:` header; the host settings may name another marker word) to state what it does rather than leave it inferred from a filename — a script
  may also version, publish, restart or deploy.
- `full-verification.mjs` — the full verification: every cycle is a Full verification playbook run (`startCycle` refuses
  without one, `FULL_VERIFICATION_NEEDS_RUN`), started by an entrance (`full-verification-run.mjs startEntrance`): on
  request (`POST /api/verification/start`, the dashboard's button), from an issue's start dialog, or, where configured, after
  `fullVerification.afterDeliveries` (default 0: the engine never starts one on its own; `full-verification/reminder.mjs` says
  when the next is due, `remindAfterDays`, default 7, read by `attention.mjs`) deliveries per stage that no cycle covered (`verification-trigger.mjs`: a delivery retires only from an entry whose
  whole suite ran, `coverageEstablished`; a stage whose last automatic cycle proved nothing or withheld its commit waits for as many more, and one with no delivery made since its last automatic cycle began waits for one; the check
  waits while a Full verification run is being started or previews, `setEntrance`; no daily time: `fullVerification.at` starts nothing), `supervisor.freeze`
  closes admission to the writing runs of the projects it verifies (its scope, `cycleScope`: projects with a stage it drives plus
  each one's whole module pool, a pool with no driven stage outside it, decided from one reading, `readCycleConfig`, kept as `record.scope`; a run of any other
  project is never paused, withheld, refused or waited for; an unreadable listing or configuration refuses the cycle
  `FULL_VERIFICATION_SCOPE_UNREADABLE`, nothing frozen; the thaw resumes only the scope's pauses, others in `leftPaused`;
  only pools wholly in scope are checkpointed; a release whose resolved target drifted is `STAGE_DRIFTED`, one a fresh reading
  cannot clear `STAGE_UNVERIFIABLE`) (`run-exclusivity.mjs writesCheckout`: delivery, release or in place; for a *whole*
  run, starts, continuations, finalize and reconcile refused `FULL_VERIFICATION_FREEZE`, an automatic reconcile deferred to
  the thaw, operations still in admission tracked as `pendingWrites` and re-checked before delivery; a writing start whose provisioning destination (project repository or Git store) is in the snapshot is refused, so in practice none starts; a contained run already started
  continues, finalizes and reconciles, its writes waiting at the gates; Analysis, Triage and inquiries
  go on; so does a *contained* writing run (`run-exclusivity.mjs wholeFreeze`: confined turns, own worktree, no link or mount into what the cycle snapshots), whose seat turns continue while only its drive on a cycle host (pinned HostName) and its writes into a snapshotted repository wait at `server/cycle-gates.mjs` until the thaw (holding no slot or stage instance, on `run.cycleWait`/`run.cycleWaits`, excused from the wall clock, ended in begin order by `endSeq`; operator operations answer 202 `waiting`); in-place, release, unreadable and unconfined runs stay *whole*, and for them `run.freezeRequested` withholds any seat turn not yet invoked, checked as the last
  statement before the runtime call; live runs pause as `full-verification`, `manualPending` when an operator pause
  was pending too), waits until no whole writing run, pending operation, write into what it snapshots, committing project action (lock detail; the panel refuses one with 409, the CLI keeps today's behaviour) or drive of any run on its hosts is left (`waited`), each frozen await bounded by `fullVerification.maxWaitMinutes` (default 240; at the bound `interrupted`, not run, outcome skipped, admission thawed naming what was in flight), then per stage, one at a time per staging
  host: on a host with dynamic instances (a project there declares `testDrive.modules.instance`) no run and no release —
  the checkout snapshotted (`gitWorktreeProvider`), `modules.instance.fullSuite` driven on an instance of the cycle's own
  (`instanceCycleTarget` through `runChecks`, an instance slot waited for), and before the destroy, when the suite failed on
  named tests alone, each failed test rerun alone on that instance (`runtime/full-verification-rerun.mjs`: on by default
  but only with a command that selects named tests, `fullSuite.rerun.test` with `{{test}}`/`{{tests}}` or `rerun.namedTests`
  for the tier's test command, else `cannot-select-named-tests`; `rerun: false` opts out; no rerun for a non-test failure
  (instance down, suite timed out or unread, another command failed: `not-a-test-failure`) or more than `rerun.maxTests`
  (default 10) reported failures on an entry the gate made red, inherited ones counted (`over-bound`; a passed gate, every
  failure inherited, stays green); a pass only on a rerun that completed with its
  collectors and a readable report; the reason on `entry.rerun`). All passed alone: green, `entry.flaky` in `cycle.json`,
  the API and the event, two `.selftest-history` lines per test (a failure and a pass on one tree), a note on the project's
  open flaky-test issue or a new one (`openedBy.from.subject: 'flaky-tests'`); a test that failed again keeps it red, its
  issue listing only tests that failed twice and naming the flaky apart; next cycle a flaky test is never inherited
  (`flakyAgain`). It is destroyed however it ends, the outputs kept in
  `issues/.verification/<date>/<cycle id>/<project>/`, the snapshot's covered deliveries recorded
  (`staging-coverage.mjs cycleSnapshotCoverage`), a release entry on that host refused `HOST_HAS_INSTANCES`, a missing
  suite `FULL_SUITE_UNDECLARED`, `modules.browser` without `fullSuite.browser` `incomplete`; elsewhere one Deployment run
  (environment staging, `runOptions.fullVerification`) per `infrastructure.staging` in the run home
  `issues/<project>/.verification-<date>/` (`issues.getRunHolder`, never an issue); each drive against the previous green
  cycle of its mode (`runtime/full-verification-drive.mjs`); a framework one of whose pool instances is driven in the cycle
  waits (`state: deferred`) and, when an instance entry's snapshot materialized its checkout, gets no drive: its entry is
  derived from those instance entries (`deriveEntry`, `mode: 'derived'`, `derived {rule, from, red, unmaterialized}`; green
  only when every one is green, settled, ran its whole suite and established coverage, else red naming which and why), its
  deliveries read through their copies (`viewReader`, `coverage.basis: 'instance-views'`; a path no copy held leaves a
  delivery indeterminate `not-materialized`, never retired), its recheck `no-snapshot`, its commit compared with the copies,
  its red issue quoting their failing tests, `recover()` marking it interrupted with nothing to destroy; with no materializing
  instance entry it is driven as any other (`derivation.state: not-derived`); each entry records where its snapshot lives (`entry.snapshot`:
  repository, own commit, excludes, materialized links with their owning checkouts) and whether its checkouts were moving
  around it (`runtime/full-verification-snapshot.mjs`: a `git status` reading with modification times just before and just
  after the snapshot; `snapshotMotion` names the newest change, the paths changed within 5 minutes before it and those that
  differ between the readings; `snapshotDuringEdits` true/false, null when any checkout's reading failed; information only, no verdict changes; a red entry
  shows it in `cycle.json`, its issue text and the event's `movingPaths`); before the outcome, information only and on a
  2-minute bound of its own (`changesMs`; a throw or the bound is `changes.error`, never an interruption), `record.changes`
  (`cycleChanges`): per snapshotted checkout the commits since the previous cycle's snapshot HEAD (else since `COVERAGE_BASELINE`),
  each a cycle checkpoint, delivered runs by content (`staging-coverage.mjs commitDeliveries`) or by hand with author and subject,
  the deliveries the last verification did not cover and the uncommitted paths; `GET /api/verification/latest` `changes` (`changeList`:
  issues delivered, commits by hand, uncommitted), the page and a red issue (after its failing tests) show it in that order; still frozen, handles the
  outcome (all green: every green entry snapshotted again first (`entry.recheck`); a pool whose checkouts moved since,
  a framework's seen through an instance's link included, runs no checkpoint (`outcome.bump.withheld` with the moved
  checkouts and paths, `outcome.committed: false`, `entry.commitWithheld`; entries stay green; such an entry retires only
  its `covered` deliveries, `coverage.retires`, its indeterminate ones keep counting and an automatic cycle like it holds
  its stage back, verification-trigger.mjs); otherwise each framework's `checkpoint --minor`, then its instances' `checkpoint`
  in `poolMembers` order, stopping at the first failure, through the engine-only `args` of `startProjectAction`, and after
  every attempt (failed or interrupted included, `recover()` for the latter) approach (a): the commit's tree listed in its
  checkout and each tested view (own snapshot, instances' materialized copies; for an instance whose checkpoint commits what its
  links point at, each of its own links read in its snapshot, `followedViews`) listed in its own repository, compared by blob
  id (a tested path missing from the commit counts too); differences beyond a version-only change of the root `version`/`package.json`/`package-lock.json`
  (the top-level version fields located in the parsed document, nothing else changed), and changed paths no
  view holds, are `step.afterCommit` and `outcome.bump.untestedCommitted`, reported and never reverted; any red: no action, one issue
  per red project with its failing tests, excerpts and `failing-tests.md`, `openedBy.from {via: 'full-verification', cycle}`);
  a run of such an issue, or an inquiry naming one as `relatedIssue`, gets that cycle's evidence frozen read-only into its window
  (`runtime/cycle-evidence.mjs`, `window.cycleEvidence`: `cycle.json` filtered to the issue's project and a pool the record names
  with it, each exposed entry's `checks/`, own caps `windowLimits.maxCycleEvidence*` with truncation and omission notes, `pruned`
  when the record is gone; execution-contract.md "Full verification evidence");
  then thaws, resumes what it paused, keeps `issues/.verification/<date>/cycle.json` (`outcome`) and tells the top-level
  supervisor (`verification-ended`, always waking: outcome, record, evidence); it resolves no issue. execution-contract.md "Full verification freeze".
- `runtime/path-overlap.mjs` — would this candidate write files another live run, of its project or another, is touching? Compared at the real destination, through links (`related` plays no part): expected paths from the issue's earlier runs (retained worktree, patch, plan text; none reads `unknown`, never `none`), a live run's from its worktree now and its plan. On readiness and preview as `pathOverlap`, an information prerequisite; every start reads it again and records `run.startOverlap`. It refuses nothing, for operator and supervisor alike. docs/top-level-supervisor.md "Readiness".
- `runtime/module-pool.mjs` + `runtime/module-locks.mjs` + `runtime/module-hooks.mjs` — a framework project and the instances naming it (`framework:` in projects/<id>.yaml) share one module pool (the framework's modules plus each instance's own, owned by the member whose real checkout holds them). A coding run locks its issue's triage modules at start (a module another live run holds refuses the start, 409 retryable `MODULE_LOCKED` naming the holder, before anything is reserved; the ready queue shows `blockedBy module-lock` and `capacity-freed` says `module-lock-released`), grows the lock with each revision's affected modules before any review (waiting, wall clock excused; the youngest run of a wait cycle yields and re-takes its whole set), and releases it at its end and at a pause (a paused run owes its set, `moduleLocks.owed`: its answer or resume is never refused for a lock, the decision is recorded and the engine takes the set again before anything goes on, waiting for a holder; so does an ended run's Resume, Continue playbook, Refresh checks, Accept check result, Retry input and Finalize (202 `waitingFor: modules`), while recover and integrity dispositions still re-take and refuse; the recorded decision reserves its modules (`<pool>/reservations/<runId>.json`, standing while the run lock's owner is alive or unknown, or until the next start carries a shutdown-interrupted decision on), so a later start sharing one is refused `MODULE_LOCKED` naming the waiter, shown in readiness, preview, the ready queue and the project page; lock.mjs identity: dead taken over, unknown never, a run that ended is stale). With the framework's `modulePool.hookReader`, a hook signature change puts every subscriber in the pool into `affectedModules.viaHooks` (module, project, hooks), locked, tested in the drive or in a subscriber drive of its project; a failed reading makes the modules check unavailable. `moduleLocks` on readiness, preview and the project page. execution-contract.md "Module locks", "The modules tier".
- `runtime/stored-results.mjs` (parts `format`, `content`, `claims`, `drive`, `cycle`, `words`) + `runtime/engine/stored-drive.mjs` — the framework's stored selftest results (`testresults.json` beside each module) in a modules drive: the records given through `--results=`, the answer read strictly with a plain drive when it proves nothing, one run per module content at a time until what failed is voided (marks in `<locks>/<pool>/content/`, never a pass), a delivered pass written back, and the extra modules with the proof of what a revision broke. `format.mjs` alone knows a field of the framework's formats. `index.js` settles a dead panel's tests at start (`sweepTesting`). execution-contract.md "Stored selftest results", project-infrastructure.md for switching it on.
- `staging-coverage.mjs` — which delivered runs a staging release carried, from content: each delivery's patch names its blobs per path, a staging release (a Deployment run in the staging environment, or an older Staging run) compares its snapshot once as it releases (`run.release.coverage`), an older green one is read from its retained archive. `stagingPendingReport` is `GET /api/projects/:project/staging-pending` and `overview`'s `stagingPending`: `pending`, `indeterminate`, `batch.ready`, and deliveries from before `COVERAGE_BASELINE` only as `history.count` (their content is never read). It starts nothing. `deploy_staging` names its candidates `indeterminate` (`deployed-content-unproven`) and clears nothing: only a staging release does. Notes go through `issues.createEngineNote`, kept beside an archived issue until restored. docs/staging-deployment.md "What a release covers".
- `config/release-plan.mjs` + `release-selection.mjs` — where a staging or deployment run releases: the Deployment
  playbook's `runOptions.environment` is `staging` (default), `production` or `staging-then-production`, never
  production by default. For production without a releaseId, `selectStagedRelease` fills it with the newest green
  staging release (open or packed issue) whose content identity equals the checkout's, read through that release's
  own projection (`destinationFingerprint`); old receipts are read from their verified archive. No match refuses the
  start before reservation (`NO_GREEN_STAGING`) and the start dialog offers the latest green release; a named
  releaseId overrides. staging-then-production promotes the run's own staging archive only after the staging release
  and every staging assessment passed (phases guarded by `when: release.mode == …`, `run.productionRelease`). The
  supervisor starts production only on an Authorize to `ask_release_authorization` bound to that preview.
  docs/tactical-playbooks.md "Deployment environments".
- `runtime/call-cost.mjs` — a supervisor call's, consult seat's or run step's estimated cost from its own tokens and `roster-pricing/<id>.yaml` (unhashed, beside the entry; frozen into a run's snapshot participants), when the runtime reports none; a Codex/antigravity delta counts only after a turn that proved a clean baseline (`state.ownUsageSession`; for a run step the seat's `usageBaseline`, taken off at launch and given back only by an attempt that never started); input that includes the cache (OpenAI, Gemini CLI's `inputIncludesCached`) is not charged twice. Marked `estimated` on the ledger, `cost` on the view, `step.cost` (`basis` reported | estimated with its rates and source | unknown with a reason) on a step; else unknown and counted.
- `runtime/ledger.mjs` — append-only spending ledger (`issues/.supervisor/ledger.jsonl`): `reserve`/`settle`/
  `release`/`wake` lines, replayed on load, a torn final line truncated and reported. An outstanding
  reservation counts in full (fail closed); an unknown cost never gets an average, it consumes the
  unpriced-run allowance; an overage is recorded on the settlement and the window holds what was really
  spent. UTC windows (no org timezone in config; another zone throws). Wakes are durable so a restart
  mid-chain resumes the same call count. New session cannot alter it — separate file from `state.json`.
- `runtime/spending-policy.mjs` + `issues/.supervisor/spending-policy.json` — calendar windows beside the
  session limits: `daily`/`monthly` `{starts, usd, unpricedRuns}`, `perWakeCalls`, `concurrent` (an older
  `perIssueStarts` key is accepted and ignored: retries per issue are the session limit `maxStartsPerIssue`); unpriced runs and unpriced CALLS have separate allowances (one shared pool let calls exhaust
  the run budget while staying unbounded). A window checks exhaustion FIRST — committed >= the USD ceiling
  refuses every subject, priced or not — because an unpriced allowance permits risk while money remains, never
  a bypass once the overspend is known. Money is integer micro-USD throughout; dollars only at the edges.
  A reservation that cannot be written stops the call. Validated at startup; absent/unparseable/invalid means **not active**, and only the
  session limits gate (`spending.decides` on the view says which). Active, the session limits still gate first
  and the windows gate as well. Scopes are exact: `maxCalls`, `maxRuns`, `maxStartsPerIssue` and the
  failed-launch guards per SESSION (Start and a server restart resume them; only an operator's New session
  renews them — the model has no reset action); `perWakeCalls` per durable event chain; daily/monthly starts,
  money and unpriced allowances in persistent UTC windows across sessions; `concurrent` instantaneous
  occupancy. `state.history` accumulates earlier sessions' usage as accounting that decides nothing. New
  session restores no spending — the ledger is a separate file — and exactly the session limits.
  A start reserves the configured
  `maxCostUsd` carried from its preview, before the external call; without one it is unpriced and draws on
  that allowance. Settlement happens where the run's outcome is first observed; a definite non-start releases
  with a reason, an uncertain one stays committed. A per-wake refusal ends the chain, never the activation.
- `supervisor-summary.mjs` — what the top-level supervisor is shown: run, step, preview and issue summaries, plus
  the authoritative `remaining` budget block. Detail is on demand via `get_step` and `get_file`. A run change reaches
  it as `runDelta` (status, phase, checks verdict, blocked reason, what it acts on), `get_run` only for detail; a live
  run's progress wakes nobody and rides with the next wake (`holdProgress`).
- `notifications/` — operator alerts (docs/operator-alerts.md): `notifier.mjs` reads `attention.mjs attentionItems` (the
  inbox's own classification, supervisor questions through a getter) on a server-owned timer started after the top-level
  supervisor, keys each waiting event (pause id, owner input, recovery occurrence = `recovery.continuesFrom ?? detectedAt`
  or the journal finding's `detectedAt`, supervisor question id), alerts once per key (`state.json` `seen`, baseline before
  `installedAt`), groups arrivals, and sends one Web Push (`webpush.mjs`: RFC 8291 + VAPID on node:crypto, TTL 1 h, no
  redirects, host allow-list) per opted-in device; at least once (a send cut by a restart is resent), finished attempts
  logged once per `{deliveryId, n}` and repaired at start; an opt-out marks devices revoked before anything else and
  replies with accepted sends (until response + 1 h) and uncertain ones (no time; older than 2 h counted). `waits.mjs`
  reads time to response from run records (`run.recoveries[]`, decision steps, `ownerInput`), `attention-times` prints it.
  Run summaries read only `journal-recovery.json` and `legacy-journal-disposition.json` (never `events.jsonl`) and both
  caches sign them; the finding is published with `writeExclusive` (link, never replace); recovery entry and exit go
  through `run-control.mjs enterRecovery`/`leaveRecovery`.
- `ready-queue.mjs` — what the supervisor could start next, read by the engine and sent in the prompt as `readyQueue`
  when it says something new: the declared campaign's issues (no campaign: the whole panel) in dependency order, each
  with `blockedBy[].until {event, at}`; an observation, `start_run` still decides. When an issue that waited could start
  now (`supervisor.checkoutHolder` reads which live in-place run holds a project's checkout, owned run or not) a `capacity-freed` event wakes it with `next`,
  past the wake filter. `recommended-starts.mjs` reads what a finished triage recommends, how its automatic start was refused (`auto-start-legacy.mjs`: records from
  before `retryable`) and what `start()` would refuse it for now (`supervisor.freezeHolds`, held models). A poll reads the queue only when its inputs moved (listings, owned runs, counters), else once per `queueIdleMs` (ten polls). docs/top-level-supervisor.md "The ready queue".
- `handoffs.mjs` + `handoffs/` + `handoff-files.mjs` — what each issue waited for between triage and its first coding run: segments recorded from the
  queue's readings in `issues/.handoffs/`, one primary cause per instant, over every coding start the issue could have (`causes.mjs`, from the queue's `attribution`; a person's refused request, read from the record, is measured only), the report behind `npm run handoffs` (`report.mjs`).
  `tools/handoff-replay.mjs` compares schedulers on a virtual clock. docs/top-level-supervisor.md "From triage to coding".
- Review-rounds wake (docs/top-level-supervisor.md "When a review loop does not converge"): the engine records each review
  round it has decided and moved past on `run.reviewRounds` once (`recordReviewRounds`, keyed restart window : phase : round,
  blocking findings with locations, a per-loop `nonApproving` count; a run first loaded by this code keeps its already decided
  keys in `reviewRoundsBaseline`), and hands a new non-approving one to the top-level supervisor, waiting at most 15 s
  (`supervisor.mjs` `onReviewRounds`, `top-supervisor.mjs` `admitReviewRounds`). At each count in the host setting
  `supervisor.reviewRoundWakes` (default `[3]`) one always-waking `review-rounds` event per run, loop and threshold is
  admitted, durably in state.json before the engine goes on; its record on the owned run is queued/sent/delivered, delivery
  at-least-once (delivered only once the reply is in the chat; a crash, a discarded session-mismatch reply, a retried failed call or a Stop that aborted the call, then Start, can repeat it); an event whose run record is gone is dropped with a log line.
- `runtime/run-metrics.mjs` — convergence measurements read off the run record, never stored by the engine:
  round EXECUTIONS per phase ((cycle, round) pairs a seat ran in, with `cycles` and `maxDepth`) beside cycle
  restarts and ignored `restartPlan` requests; the elapsed time split into agent time / operator wait /
  suspended / other, built from disjoint intervals because a decision step and `controlSuspendedMs` record the
  same answered wait twice (`waitsInControlTotalMs` names it, `overlappingSuspensionMs` is recorded suspension
  inside a wait, `inconsistentMs` when the parts exceed the whole; an open question is never taken out of an
  older record's total); and reviewer finding
  SLUGS (id after the seat prefix) as distinct / matched by another seat in the same review / restated by the
  same seat / repeated later — slug equality is evidence of agreement, not proof of one defect, and the reading
  says so — with `findings.blockingByRound` giving each review's blocking findings (`blocking`, `blockingSlugs`). The engine marks each coordinator effect's `reset` (`plan`/`evidence`); a fresh first step that no
  recorded reset explains is an inferred restart (`restartsInferred`, basis `inferred`/`mixed`), reconciled
  boundary by boundary so a record resumed across the upgrade keeps its history. Check time is `checksMs` (union of every
  recorded check interval: `checkResults` and their attempts, `priorCheckResults`, `baselineChecks`, and `checkHistory`
  entries' `runs`, each check run's own interval; never the span around them) and `waitingForChecksMs` (the part no seat
  turn, finished or still in flight, overlapped, taken out of `otherMs`); `regressionsAfterApproval` counts checks that
  failed (inherited failures included) or whose baseline comparison named new failures, on a revision approved when they began
  (the engine records `afterApproval` on each `checkHistory` entry; older records are inferred, `regressionsBasis`).
  On `GET …/runs/:runId` as `metrics`, in the run summary,
  and totalled per group in `overview`; in `bySeat` the whole-run figures are a participation cohort and only
  `seat` is that seat's own turns and time. Compare groups of the same `configHash` before changing seats or models.
- The supervisor's own trouble is never taken out on its runs (docs/top-level-supervisor.md "When the supervisor itself fails"): its model out
  of quota stops the activation (`stopped`, nothing substituted, Start continues the session); a reply it could not read or a call that
  started and failed leaves it `active` and is retried after a doubling wait (`state.ownFailures`, five in a row end it); whatever ends an
  activation on its own account (`ownEnding`) leaves the owned runs as they are. Only an operator's Stop stops them: a service shutdown ends the activation
  and leaves its runs to the run supervisor (`service-shutdown`, resumed at the next start), and a `recovery-required` that only a
  run's recovery caused ends at Start once that run is recovered.
- The top-level supervisor is the **management plane**; coordinators and their agents are the execution plane.
  Its charter is fixed in the prompt and no message replaces it. Visibility is panel-wide and unconditional —
  `projects` is every project, a named one is checked for existence only, and `focus` merely orders attention.
  It has no direct checkout command and no action that starts a full verification cycle (a person does;
  docs/top-level-supervisor.md "Starting a full verification cycle"). Deliberately, `start_run` with `apply-to-source` authorizes engine-owned
  application of an approved patch to the destination named in readiness/preview. Patch-only delivery remains
  selectable; this bounded indirect write authority does not authorize commits or arbitrary scripts. Safety is carried by the
  capabilities themselves (budgets, concurrency, per-issue retries, archive policy, action vocabulary).
- Its prompt carries `seatModels` (every roster entry with `verified`/`verification` evidence, `available` from
  the host availability store, `contextWindow`, `efforts`, `notes`) beside `playbooks`, because a playbook's
  participants are defaults and `runOptions.participants` may name any roster id for any seat. `overview {}`
  (`supervisor-overview.mjs`) returns the whole panel: open issues with age and priority, and run history with
  rates that always carry `{of,total}`, live/paused excluded from denominators, archived issues included,
  `readiness {project,issueId?,playbook?,runOptions?}` (`supervisor-readiness.mjs`) reads repository, ownership
  and budget fresh as `baselineReady` (never "runnable"); naming a playbook resolves it and evaluates its base
  policy too, reported under `configuration` with `configHash`, observed head/source fingerprint and
  `observedAt`. It reserves nothing and spends no allowance, and is an observation, not a guarantee —
  `start_run` re-checks everything — admission stops at the first refusal, so without it a
  budget-blocked supervisor reports whichever fault it last saw. Groupings are by seat·model and by the run's exact resolved `configHash` (on `run.playbook.configHash`, else read
  back from the snapshot), so editing a playbook starts a new group instead of rewriting old statistics.
- `issue.dependsOn` (`issue-dependencies.mjs`) names prerequisites; the supervisor's `start_run` refuses while one is
  unsettled (no disposition, not archived) and `overview` shows `waitingOn` and a 7-day `flow7d` per project. A cycle
  of any length is refused. An accepted split chains its parts in triage's order (`owner-input.mjs`). Provenance
  (`openedBy.from`, a tree) and order (`dependsOn`, a graph) are separate: a follow-up or finding is born after its
  parent's run ended, so it gets no automatic prerequisite. `issue-family.mjs` derives both on read (`family` on list
  items, `GET …/issues/:id/family`); the list nests children under parents, the issue page shows `IssueFamily.vue`.
- Run deletion: `DELETE …/runs/:runId` (`supervisor.deleteRun`, operator only; the trash icon on the issue page deletes
  on the click) removes a settled run's workspace (`launch.removeRunWorkspace`, never an in-place checkout), its
  `runs/<id>/` and its step folders, under the issue's run lock; live and paused runs are refused. Step reservations
  stay so numbers and provenance never repeat; the ledger stays as accounting. Its `refs/devpanel/*` go too when the
  retention gates, read before anything is removed, hold (`runtime/ref-retention.mjs`, `refs` on the result);
  execution-contract.md "Retiring refs/devpanel/*".
- Manual landings: `POST …/runs/:runId/landed` (operator) and `mark_landed` (supervisor) record `run.landed`
  (`applied`, `commit` or `checkout`, `by`, `landedAt`/`recordedAt`, `handChanges`, the run's latest `revision`) on a settled
  run, once: `supervisor.markLanded` loads the run's engine holding the run lock and `engine.recordLanding` re-reads
  the run under that lock, judges every refusal on that reading, and writes it through the engine's queue. An explicit claim — nothing is read from git — that makes
  `run-result.mjs` read `delivered`/`manual-landing` and the explanation name who landed it; outcome, closure and approvals
  are untouched. Refused when the engine already delivered to the source. The overview counts `delivered: { engine, manual }`
  per run group (with `deliveryRate`) and in `flow7d`, and lists each open issue's delivered runs.
- `issue.priority` is execution order (`urgent|high|normal|low`) with `reason`, `by`, `at` and `previous`. Set by
  an operator (issue page, `POST …/issues/:id/priority`) or the supervisor (`set_priority`); a coordinator may
  recommend but never write one. Pre-existing issues read as **unset**, never defaulted. `priorityHistory` is
  append-only and the decision in force is derived from its last entry.
- `top-supervisor.mjs` / `top-supervisor-service.mjs` / `supervisor-response.mjs` — the top-level supervisor:
  its chat is not in `state.json` but beside it, `issues/.supervisor/chat.jsonl` (or the `chat-<ts>.jsonl` a New session
  names in `state.chatFile`; `supervisor-chat.mjs`: appended per save, amendments as lines, kept whole in memory), and
  readers get it bounded: the newest 200 messages / 256 kB on `GET /api/supervisor`, older pages on `GET /api/supervisor/messages`,
  a message over 16 kB cut (`truncated`) and whole only on `GET /api/supervisor/messages/:id`; a state still holding `messages`
  migrates at load (prompts to their files first, then the chat file, then the state); one persistent native session, one proposed action per reply as a single JSON object, one formatting-repair
  turn; `infrastructure` (per project), `seatModels`, `playbooks` and `remaining.history` go in full only when the
  session has not been sent those bytes, else as a marker naming `get_context {block, project?}`, and all again
  every 400 000 characters for compaction (`supervisor-context.mjs`, `state.contextSent` bound to the session id
  and written only after a call returned on it; a resume answered from another session is a failed resume, the
  next call a new session in full; `state.lastPrompt`; docs/top-level-supervisor.md "What a prompt repeats"), existence-checked projects (visibility is panel-wide; `focus` only orders attention), preview-hash
  binding, budgets and archive permission. Limits
  are `maxCalls` (runaway guard, default 200), `maxStartsPerIssue` (retry guard, default 2), `maxRuns` (ceiling,
  default 20), `maxConcurrent` (default 1). There is deliberately no activation time limit. The run supervisor
  enforces one live run per issue, in-process and against persisted runs with a live lock owner. Several issues of a project may
  run at once: deliveries and base snapshots take turns on each repository's delivery lock (`runtime/source-lock.mjs`), remote test
  drives wait for a slot per resolved staging host (`testDrive.maxConcurrentDrives`, default 2, `runtime/drive-slots.mjs`; pinned to that
  host, the wait recorded on `result.driveSlot` and, with no seat turn running, excused from the wall clock), and only a live in-place run, or two release-tactic runs,
  stay apart (`run-exclusivity.mjs`).
