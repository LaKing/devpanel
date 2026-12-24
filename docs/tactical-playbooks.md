# Tactical playbooks

The start dialog offers seven playbooks. Triage uses a coordinator for a short handoff
and an investigator for the technical work and final disposition. Other coordinated
playbooks may occupy additional worker seats. Every occupied seat has its own
session and scratch directory.
The engine currently schedules seats **sequentially**; the coordinator cannot
advance past a round until every occupied seat has returned a valid result.

| Playbook | Required worker | Optional workers | Result |
| --- | --- | --- | --- |
| Analysis | `analyser` | `analyser-2` … `analyser-5` | Combined investigation and actionable issues |
| Triage | `investigator` | none | Coordinator handoff, precise investigation, direct disposition |
| Implementation | `implementer` | `auditor-1` … `auditor-4` | Approved changes applied to development source and verified; patch-only delivery selectable |
| Plan and implement | `planner` (also implements) | `auditor-1` … `auditor-4` | Plan consensus followed by implementation consensus |
| Deployment | `release-operator` | `verifier-1` … `verifier-4` | Checkpointed staging release and recorded tests (the default `staging` environment), or promotion of the exact successfully staged archive to production |
| Prompt | `worker` | none | One seat does the whole task; delivered, unreviewed |

All optional seats default to unoccupied. Configure them in `participants` in the
playbook YAML, or in the start dialog. API overrides use
`runOptions.participants: {"auditor-1":{"model":"gpt-6-astra"}}`; `null` clears an
optional seat. A required seat cannot be cleared. No auditors means **no independent
audit**, explicitly recorded in closure and displayed in the issue page.

A seat's model is never replaced automatically: when its provider's quota runs out
the run stops with its work kept and is resumed once the model answers again
(execution-contract.md "Cost reporting, and a quota that runs out"). A playbook's
`fallbackModels`, an allowlist of roster IDs captured in the run snapshot, is still
validated and recorded, but the server installs no selector that would read it.

Implementation, Plan and implement, and Prompt default to `apply-to-source`.
Starting one authorizes engine-owned application at the destination shown in
readiness/preview. Choose `worktree-diff` to review a patch before applying it.
Source drift or a changed path under a materialized symlink leaves the patch and
worktree available: apply manually or rerun. Only verified destination content
satisfies source delivery. The engine leaves HEAD and the source index unchanged.

The old `standard-change`, `careful-change`, `tight-change`, `prototype`, `review`
and the one-time `migration-*-gpt` playbooks were removed on 2026-09-25; their IDs no
longer resolve for new runs. Already snapshotted runs retain their own algorithm.
Review of existing material belongs in Analysis.

Default seats (since 2026-09-26): every coordinator is Claude Opus 5.5 (`opus-5-5`)
at medium effort. The source writer of Implementation and Plan and implement
(`implementer` / `planner`) is Opus 5.5 at medium, and their `auditor-1`
is occupied by default with Fable 5.2 (`fable-5-2`, since 2026-12-08; GPT-6.2 Sol before) at medium, so those playbooks are
independently audited unless a run empties the seat. The audit prompts define what may block: an acceptance
criterion unmet on a path that ordinary use reaches, a regression, or a new way to lose data or to pass an access
check. An auditor records every other finding as non-blocking. Other worker seats (analyser,
investigator, release operator, prompt worker) keep their own efforts. Any seat's
model and effort can be overridden per run.

## Coordinator and consensus

An author may ask for a diagnostic drive: the check target on its revision plus a
patch kept outside the worktree, to gather evidence without adding diagnostic code to
the candidate. It is never reviewed, delivered or counted as a check
(execution-contract.md "Diagnostic drives").

Every newly resolved playbook assigns its coordinator `coordinationOnly: true`.
The engine runs that seat from its scratch directory in the adapters' tool-free
mode: no source tools, shell, MCP, skills or inherited tool configuration. Workers
retain their normal access. Old snapshots keep their recorded policy.

One exception (phase 1 of the seat-access fence, harness/README.md "Seat hygiene"): a step
marked `access: read` — the triage step of Implementation and Plan and
implement — runs its coordinator inside the seat fence with the run's source
snapshot mounted read-only, read tools and an offline sandboxed shell, in its
own session and CLI home (`p.readSession`, `cli-homes/coordinator-read`), so
later coordinator turns stay tool-free and never carry the source text. It
lists what it established in `triageResult.facts` with evidence and asks the
owner (`autonomy.verdict: needs-owner-input`, a `requirement-conflict` question)
when those facts show that two requirements cannot both hold.
When the fence cannot be proved (or `DEVPANEL_FENCE=off`) the step is tool-free
as before.

The coordinator sees the task, bounded captured-input excerpts, worker reports,
criteria, unresolved findings, operator decisions and engine revision/check/release
metadata. It does not inspect source or independently redo a worker's checks. It
routes technical uncertainty to the responsible worker and reconciles reported
evidence against the objective. Every coordinator turn receives the frozen initial
report followed by newest notes and supporting text (up to 16 files and 60,000
bytes, shared so large files cannot crowd out short decisions). Explicit scope and
approval records govern; recency alone does not confer authority. Omitted sources
and truncation are explicit, and missing excerpts do not establish missing approval.
Supplied reports omit duplicate narrative and the coordinator's own earlier messages.
Validated structured worker outputs remain complete, including verdicts, revision
identity, residual findings and prior-finding dispositions; narrative budget limits
must not truncate the evidence a tool-free coordinator needs to decide closure.
Invalid outputs never supply approval. Coordinator output is JSON
only, with concise handoffs and reasoning. All default coordinator efforts are medium;
workers retain the reasoning settings appropriate to their technical tasks.

Analysis now briefs the workers, collects every occupied analyser's report and
records one reconciliation/disposition. It has no preliminary source-verification
turn or second closing-report turn. Triage returns the investigator's disposition
directly. Coding/release workflows retain the audit, exact-revision and release
authorization gates; coordinator confirmations reference worker/engine evidence,
not personal inspection.


Each coding round starts with a coordinator brief, followed by the sole writer
and every occupied auditor. An approval by a later auditor cannot erase another
seat's findings. All auditors must approve the same candidate after its latest
writing turn. Plan approval likewise requires all occupied auditors to review the
same draft. A source revision or evidence-window refresh invalidates approvals.
Missing, malformed, failed, and stale audit responses never count as approval.
Protocol repair remains bounded; round or overall budget exhaustion is unresolved.

Auditors must cite a concrete criterion and location for actionable concerns.
They prefix finding IDs with their seat, and may withdraw an unsupported concern
with an explanation. The coordinator reads the complete round and directs the
next correction. In Plan and implement, `handoff.restartPlan: true` reopens the
whole plan cycle when an implementation requires a material plan change. It is
honoured only from an implement-review brief: anywhere else (a plan-review brief
in particular) it is recorded as ignored (`coordinatorEffects[step].ignored`) and
the plan simply takes its next loop round, so `maxRounds` stays in force. Plan
and implementation review exhaust by rule (`extend-if-converging`, 2026-10-01):
after its rounds (ten for plan review since 2026-11-18, five for implementation review) a loop whose last round left fewer substantial findings than
every previous round, none of them reopened after an earlier round closed it, gets one
more round without asking; otherwise the run ends unresolved, keeping the work so
far, and its explanation names any reopened finding and says whether the full drive
reached the last revision. An audit on the last allowed round holding an
`awaitsCheck` finding gets that drive before the loop ends.

### What a brief asks for

Every `brief.md` that receives `findings.outstanding` (Implementation, Plan and
implement, Deployment, Analysis) asks the coordinator to reference open
findings by ID and quote only what the worker lacks, within the handoff prompt's
2400-character limit. The Triage brief receives only the issue and the window.

The briefs that follow candidate revisions (Implementation and Plan and implement)
also say that the same timeout or crash signature on two consecutive revisions
gets a diagnostic step before another change, stated as such in the handoff. A
brief turn has no check history in its context: `checks.latest` is the latest drive,
`retrySkipped` (`failed-same-way`) and `previousDrive` appear only in some drives,
and a fresh session lacks the earlier turns. So the wording never claims a repeat
it cannot see. It sends the worker, who can read every drive under the run's
`checks/`, to compare first and treat a match as the repeat. Whether a coordinator
follows this can only be seen on a run; the templates do not enforce it.

A recorded example of such a handoff, written by hand under this wording after a
real run in which 900-second timeouts recurred over several revisions before a
person's note turned the work to diagnosis (the names and IDs are made up; it is not
a live model's output). The findings are in the worker's context, so they are only
cited; the operator's chat instruction reaches the coordinator's turn alone, so
it is the one thing quoted:

```json
{
  "targetRole": "implementer",
  "prompt": "Objective: the migration suite finishes on the candidate.\n\nDiagnostic step before another change. `migration-suite` timed out at 900 s with no output on this revision, as on the previous one (checks.latest.retrySkipped, failed-same-way). Identify the process that blocks it and measure where the 900 s go. Report what you ran and measured, then change only what the measurement supports, in this turn. Do not raise the timeout or add retries as a guess.\n\nOpen findings: auditor-1-rpc-call-unbounded and auditor-1-lock-order. Address both by ID.\n\nNot in your context, from the operator: \"the staging database is shared, do not drop it between drives\".\n\nEvidence needed next: the measurement, and the check you ran for migrations-complete.",
  "rationale": "Second identical timeout on consecutive revisions: another guess would repeat the last round.",
  "windowDecision": "keep"
}
```

## Autonomous runs

A run finishes without a person, or does not start
(execution-contract.md "Asking the owner before any work starts"). Every triage records
`autonomy.verdict`: `autonomous`, `needs-owner-input` (at most five questions in
the owner's terms, each with a recommendation) or `too-large` (a proposed split).
Anything but `autonomous` ends the run after triage (`to: ask-owner`), so nothing
stays live for it; the owner answers on the issue page, and the answers start a fresh run
or the split becomes new issues. During a run the coordinator decides technical
choices itself and records them as `assumptions`; `operatorRequest` remains for
live-checkout work, a stop the issue itself asked for or a question a plan or an
audit addresses to the owner on access, security or a documented promise
(`owner-gate`), authorization and verified requirement conflicts, one question
with a recommendation. A seat states such a question in `ownerHolds`, and the
engine asks it before plan review goes on, or before implementation, whatever the coordinator wrote
(execution-contract.md "Owner holds").

## Proportional scope

Implementation and Plan and implement size the work to the request (a one-line
title fix once grew a new module, plugin, fake router and selftest, then ended
unresolved on a test run it could never perform).
Orientation writes a few criteria stating the requested behavior; it adds no
test or coverage criterion unless the human asked for one or a named risk
(data loss, security, a reported regression) needs it, and every criterion must
be establishable inside the run. A small change is called small in the first
handoff, which asks for the smallest change in the existing code's own idiom and
prescribes no report format. The implementer does not restructure code for
testability or build scratch stand-ins for a running application, and reports
in a few sentences.

At confirmation, a criterion supported by the change and by the checks that can
run here is met. Verification that needs a running application, browser, suite or
deployment the run cannot reach is recorded once as a residual risk *pending live
verification* (`accepted: true`): it blocks neither the run's closure and delivery
nor a `resolved` disposition. Work complete in code is done; a fault found in use is
a new issue (execution-contract.md "Residual risk is recorded, not summarised away").
Only contradicting evidence or missing work makes a criterion unmet.

## Source and evidence window

New tactics default to `workspace.base: working-tree`. Project, playbook and run
base overrides still apply. Source is isolated using the existing snapshot and
symlink policy. Release packaging additionally rejects external source symlinks;
materialize them before staging. Dependencies, secrets, business data and entire log histories are
not blindly copied. Deployment workers receive the staged source archive instead
of a new development checkout.

Human input files and attachments are copied at startup, prioritizing
`000-report/response.md`, then newest notes before their attachments. Known agent-turn
folders and other unclassified `response.md` files are excluded. Published findings and recorded
external reports retain their provenance and remain inputs to the issue they create. Default aggregate limits are
100 files and 25 MiB, with a 25 MiB per-file limit; the manifest records copied bytes,
files, exclusions and omissions. Configure `windowLimits.maxInputFiles`,
`maxInputBytes`, and `maxInputFileBytes` in project YAML. A full verification issue's
run (or an inquiry about one) also gets that cycle's evidence under its own caps,
`maxCycleEvidenceFiles`, `maxCycleEvidenceBytes` and `maxCycleEvidenceFileBytes`
(execution-contract.md "Full verification evidence").

Prompts include the window summary and manifest path, plus the latest report from
each seat/phase/step. Worker views retain up to 24 reports;
`windowLimits.maxPromptChars` controls their report-body budget (default 60,000
characters). Coordinator views retain every latest structured worker output without
clipping. Metadata and the current brief are additional. Truncated worker reports
name their durable full JSON evidence file. The full
issue catalogue and copied input catalogue remain in the manifest instead of being
repeated in every prompt. Configure bounded log
captures in a project's YAML:

```yaml
evidence:
  - name: stage-application
    path: /opt/staging.app.example/runtime/log/current/project.log
    maxBytes: 262144
    required: false
workspace:
  retention:
    completed: delete       # or retain
    unsuccessful: retain
```

With no explicit `evidence` list, configured infrastructure diagnostic file paths
are attempted through local mounts. Remote-only paths are recorded as unavailable;
configure a local log export or mount when those logs must be in the starting
window. An explicit empty list disables capture. Required capture failures prevent
startup. Captures include time, original path, size, truncation and content hash.
They live under `runs/<id>/evidence/<window-id>/`, outside deliverable source.

The coordinator owns the window. A handoff, disposition or closing confirmation may choose `windowDecision: keep`,
`refresh-evidence`, or `restart-required`. Refresh captures logs again, preserves
source/unfinished code, invalidates previous conclusions and repeats all occupied
seats. Another evidence refresh is ignored until a worker has returned a valid
report; this guard survives resume and prevents coordinator-only reset loops.
Previous worker reports remain explicitly historical context until replaced by
new reports from those seats, and cannot count as current approvals. Failed
candidate checks need a correction or check refresh, not a log-window reset.
Source refresh stops with `coordinator-requested-source-refresh`; start a
new run to choose a new source snapshot. Nothing silently overwrites unfinished
work. Reports explicitly state their recorded coverage rather than claiming to
describe subsequent live changes. Older windows remain evidence.

On successful completion the supervisor removes the temporary source and scratch
space once the source is unchanged or delivery reconstruction proves the changed
candidate is preserved. Reports, inputs, log captures, issues, release archives
and operation receipts remain durable. Failed, cancelled, paused, undelivered and
quarantined work is retained for recovery. `completed: retain` opts out of successful
workspace deletion. No automatic age-based deletion of unfinished work is enabled.

## Analysis and Triage issues

Triage has one workflow: coordinator brief → two investigator seats at once, each
returning a disposition and a size. The
coordinator receives supplied issue/window context and returns a handoff of at most
800 characters. Its CLI runs from its scratch directory with built-in tools,
shell, MCP and inherited tool configuration disabled using the adapters' existing
tool-free mode. It does not inspect source, reproduce claims or create implementation
criteria. Each investigator receives the original report/window plus the brief,
performs the evidence gathering necessary for the claim, and returns the final result.
There is no coordinator re-investigation, synthesis or confirmation turn.

Investigation must be proportional to the claim. Trace relevant code and use targeted
checks when needed to establish or disprove it; stop once there is enough evidence
for a disposition. Fix design, unrelated defects and general test suites are outside
triage. A specific missing fact produces needs-information, naming the question and
next check. It never automatically launches another investigation.

Every seat has at most one formatting repair. The coordinator and the investigators
run at low reasoning effort. The five-minute run deadline and six-turn allowance
(brief, two investigators, repairs) are runaway guards, not work targets. Token and
known-cost allowances stop additional calls after 120,000 provider-accounted tokens
or $1; the final invocation can exceed those allowances. The output contract bounds
response length and finding count, and the investigator result is shown directly.
Accepted reports link the current issue; duplicates link the existing issue.
Implementation criteria belong to the follow-up fix, not to triage completion.

Triage and Analysis complete on a validated, published disposition in the current evidence
window (`reportDispositionRecorded`). This condition is restricted to read-only
assessment with no candidate delivery. Completing the run does not resolve or archive
the issue. Older snapshots retain their original closure rules and status; the UI
explains the historical implementation-criteria mismatch without changing records.
The result shows the verdict, brief explanation, elapsed time and reported cost,
with technical details and logs collapsed.

Investigators return evidence and proposed issues. The coordinator returns a
`reportDisposition`; the engine creates or links issues in the source project.
Each issue carries bug/feature classification, acceptance criteria, source issue,
run and stable finding identity. Publication is replay-safe and adds evidence
through the shared step reservation format. The coordinator receives the issue
catalogue to identify existing reports and avoid semantic duplicates.

### Two-seat sizing

The investigate phase has two seats: `investigator` (Opus 5.5, low) and the optional
`investigator-2` (GPT-6.2 Sol, low). Their steps are marked `concurrent: true`, so
they run at the same time, like the reviewers of a consensus round; the brief goes
to both and neither reads the other. Besides its disposition, each seat records an
order-of-magnitude sizing, not a design: `size` (`minor`, one write and one
hand-over, or `major`, it needs a plan), one sentence of reason (`sizeReason`), and,
for a Boilerplate project, `affectedModules` as `<collection>/<module>` paths
(framework and application modules alike). Each also gives an `autonomy` verdict
(the shape of `triageResult.autonomy`): `autonomous` only for an accepted report;
every other disposition is `needs-owner-input` with the one question the owner
must answer, and the engine treats `autonomous` on any other disposition as a
contract violation (protocol repair).

The run records one decision, `reportDisposition.sizing`, once every occupied
seat has a valid disposition (`runtime/triage-sizing.mjs`):

- **Disagreement reads as Major**: the size is `minor` only when both seats say
  minor; any disagreement records `major`.
- **Modules are the union** of both seats' lists, in order of first appearance,
  primary seat first.
- The **autonomy verdict is the most restrictive** of the seats' (too-large, then
  needs-owner-input, then autonomous).
- **`recommendedPlaybook`** is `prompt` for Minor and `plan-and-implement` for Major.

The disposition, its published issues and `byStep` stay the primary
investigator's; the second seat's output is recorded beside it and publishes
nothing. With `investigator-2` left empty, the one seat sizes alone.

The decision is persisted on the issue as `issue.json` `sizing` (size, modules,
recommended playbook, verdict and each seat's role, model, size and sentence),
keyed by the run and step that produced it; a later triage replaces it. Every
later run of the issue reads it: the run's window freezes it at capture
(`window.json` `sizing`) and the window summary every step sees carries `sizing`
and `affectedModules`; a step may also name the `sizing` context ref. The issue
page shows it under Size with a Start button for the recommendation, and the
supervisor's issue summary carries it.

### Routing: autoStart

`runOptions.autoStart` (triage only; left out of the configHash because it does
not change the run) is on by default when an operator chooses Triage in the
issue page's run dialog ("Start the recommended playbook when triage finishes")
and when the top-level supervisor previews a triage, unless either turns it off.
When such a triage closes (`completed`) with the verdict `autonomous`, the panel
starts the recommended playbook on the same issue (`server/auto-start.mjs`): Prompt
for a Minor issue, Plan and implement for a Major one. Those are the only
conditions; a duplicate or rejected report is held back by its seats' own verdict.
The start passes, in order, the shared start admission (`server/start-admission.mjs`:
open dependencies, and report trust, so an assess-only report is never escalated
to a writing playbook), then, for a triage the supervisor started, its start gate
(session limits, spending windows, concurrency, ledger reservation, ownership),
and finally the run supervisor's own admission. What happened (the started run,
or the refusal and who refused) is written once to `runs/<triage run>/auto-start.json`
and shown on the run; it is never retried. With autoStart off, a non-autonomous
verdict, or a refusal, nothing starts and the recommendation stays on offer.

Rejected and insufficient-information reports create no issues. The stored
response is shown in the issue page. Insufficient information should produce a
specific clarification question; lack of reproduction alone is not rejection.
No external response is sent and no automatic report-ingestion integration is
installed. Human, model and automated reports can already be supplied as ordinary
issue input.

## Prompt

`prompt` is the single-seat playbook for tasks that do not need coordination (the
Minor path of triage sizing). The shipped playbook delivers `apply-to-source`: the
checked change is applied to the project checkout, uncommitted, like an
Implementation's; `worktree-diff` stays selectable. The project's check runs on
what the seat leaves (the modules tier on a Boilerplate project); a failed check,
or a task the seat called unfinished only for want of that check, goes back to
the seat for at most two more turns (execution-contract.md "The single seat"). It has
no coordinator, no plan, no audit. The one `worker` seat receives the issue, the
captured-input excerpts and the window manifest, so every attached file is in
reach, and does the work directly in the isolated candidate in one turn (one
formatting repair at most). The candidate is fingerprinted and delivered exactly
as in the coordinated playbooks, so the result is a verified patch, or the live
checkout when the run is started in place. Nobody reviews it, so the seat's own
outcome is the gate: it returns `singleSeatResult` with `completed` and, when
false, the blockers that stopped it, and closure requires that completion, no
failed check, no outstanding blocking findings and delivery. An unfinished task
blocks as `task-incomplete` and delivers nothing; closure records review-only
with that justification. The worker's summary is the entire report. Its step names the `sizing` context
ref, so the worker is told the issue's triage size and affected modules and that
a Minor issue is one write and one hand-over; checks and delivery are unchanged.
Use it for
small, well-specified changes; anything that needs a plan or a second opinion
belongs in Implementation.

## The refactoring intent

Refactoring is Plan and implement with the `refactoring` intent, chosen in the start
dialog or as `runOptions.intent: refactoring`. It is not the default: a run started
without it gets none of the guidance below. The separate Refactoring playbook, the same
strategy with this intent preset, was removed on 2026-12-23. The planner owns the
redesign and implementation; the coordinator defines scope and routes reports, not
the architecture.

The objective is less unnecessary code, clearer responsibilities and interfaces,
readable control flow and robust structure while preserving all requested behavior.
The planner inventories observable APIs, defaults, errors, side effects, ordering,
data formats and relevant security/performance properties. It proposes the smallest
coherent redesign and focused before/after checks. Characterization tests are added
only for material untested behavior; existing tests must not be weakened.

Deletion needs evidence that the path is unused, including dynamic/configured entry
points. Smaller line counts alone do not establish improvement: code-golf, speculative
abstractions, new frameworks and unrelated fixes are not the goal. Compatibility
or functional changes require a separate decision. Plan and candidate audits check
both simplification and preserved behavior against the exact artifact; missing
verification is reported honestly, never treated as a passed check.

## Engine-only playbooks

A playbook with `kind: engine-only` has no seats: it binds no strategy and no
participants, and declares its own `phases`, each an engine step naming the
operation it performs (`{ id, title?, engine }`, `schemas/playbook.schema.json`).
Seat keys (`strategy`, `participants`, `budgets`, `workspace`, …) are refused at
load, and so are run options at resolution. It resolves without the roster or
any prompt (`config/load.mjs` `resolveEngineOnly`), so `config:check`, `npm run
preview`, the start dialog and the Playbooks page show its engine phases and no
seat, model or model cost; the Playbooks page has no seat to edit and the
seat-edit API refuses one.

The engine executes engine programs whole (`config/engine-operations.mjs`). An
engine-only playbook whose phases name exactly a program's operations, in order,
resolves runnable (`engineProgram`, no blocker). The only program is the full
verification (`full-verification-freeze`, `-wait`, `-stages`, `-outcome`, `-thaw`), and the
catalogue's `full-verification` playbook names it ("Full verification cycles"
below). Any other sequence resolves with one `engine-only-unsupported` blocker, and
a start is refused with `ENGINE_ONLY_NOT_RUNNABLE` before anything is locked,
reserved or probed (`supervisor.start`, and again in `reserveRun`). Preflight
never probes a harness for an engine-only playbook. The top-level supervisor's
`preview` of one carries no previewId, so `start_run` never reaches the start gate
or the spending ledger. A person starts the Full verification playbook from the
panel ("Full verification cycles" below); the supervisor has no action for it.

## Configuring releases

Before mutation, the release operator examines the configured procedure and target read-only. The coordinator must return an explicit release decision, and blocking preparation findings or open questions prevent execution. Operators and verifiers return `releaseAssessment` with a verdict, severity and blocking status per finding, plus observations. Minor nonblocking findings do not cause recovery. Superseded malformed attempts and operator answer steps are not release assessments.

A release target is opt-in. Existing `stagingDeployment` scripts do not constitute
a reversible release configuration. Under `infrastructure.release.targets`, key
entries by the existing staging/deployment environment IDs:

```yaml
release:
  targets:
    staging:
      workdir: /opt/operator-release-tools
      ownership: >-
        Sync release-owned application files and remove obsolete application
        files. Preserve instance secrets, configuration, uploads and database data.
      rollback: automatic  # or manual (stop and require recovery)
      commands:
        inspect:          { run: './release.sh inspect', timeoutSeconds: 60 }
        checkpoint:       { run: './release.sh checkpoint', timeoutSeconds: 300 }
        verifyCheckpoint: { run: './release.sh verify-checkpoint', timeoutSeconds: 300 }
        apply:            { run: './release.sh apply', timeoutSeconds: 900 }
        verifyRelease:    { run: './release.sh verify-release', timeoutSeconds: 120 }
        restart:          { run: './release.sh restart', timeoutSeconds: 120 }
        observe:          { run: './release.sh observe', timeoutSeconds: 240 }
        test:             { run: './release.sh test', timeoutSeconds: 600 }
        restore:          { run: './release.sh restore', timeoutSeconds: 600 }
        verifyRestore:    { run: './release.sh verify-restore', timeoutSeconds: 300 }
```

These are **illustrative operator commands**, not bundled scripts. If the release operator must read installed procedure files outside the source snapshot, declare their directory in `workspace.tooling.allowedRoots` in the project YAML; these are read-only roots, not additional authoring directories. Every phase is
required. Commands run on the authoring host in the configured workdir and may SSH
into the declared container using installed credentials. Models cannot substitute
shell text, command paths or destinations. Commands receive:

- `DEVPANEL_RELEASE_ID`, `DEVPANEL_RELEASE_ENVIRONMENT`
- `DEVPANEL_RELEASE_ARCHIVE`, `DEVPANEL_RELEASE_SHA256`
- `DEVPANEL_RELEASE_STATE_DIR`, `DEVPANEL_RELEASE_STARTED_AT`

`checkpoint` must capture all state needed for reversal, including relevant package
and configuration state and a consistent database checkpoint. `verifyCheckpoint`
must verify that checkpoint can be restored. `apply` consumes the exact archive,
syncs/removes only owned paths, installs required dependencies and performs declared
migrations. `verifyRelease` must verify the target's installed source against the
archive identity. `observe` captures the relevant startup log window. `test` runs
the appropriate environment-specific checks; production tests must be safe for
production data. An exit status of zero is the command's explicit success contract;
the engine cannot prove a backup or remote release correct independently of the
installed verification procedure.

A Git commit alone is not a data rollback. A restore that discards writes made
after deployment may be unacceptable; configure maintenance/draining or a suitable
forward-recovery procedure as part of the project's commands and policy.

Command logs are retained under `runs/<id>/evidence/release/`; agents receive bounded excerpts and paths to read the full captured logs.

The engine records intent before each operation, bounds output and time, and
refuses to replay failed or interrupted mutations. It shares the legacy staging
operation lock and excludes concurrent project actions. Once application mutation begins, failures invoke `restore` and
`verifyRestore` under automatic policy; manual policy or failed recovery leaves
`recovery-required`. Concerns from release verifiers or coordinator rejection also
invoke that recovery policy. Successful rollback still leaves the release run
unresolved. Inspect the durable receipt before any manual retry.

### Deployment environments

The Deployment playbook releases to one of three environments, named in
`runOptions.environment` (the start dialog's **Release environment**). Its `staging`
environment is how a staging release runs: the separate Staging playbook was removed
from the catalogue on 2026-11-07, with no alias. Its earlier runs, archives and coverage
still read unchanged, and an installation that overrides `playbooks/staging.yaml` in its
host-config deletes that file (it no longer resolves).

| Environment | What the run does | releaseId |
|---|---|---|
| `staging` (**Staging**, the default) | Releases this run's snapshot of the project checkout to the staging target and records what it carried (`run.release.coverage`, `run.release.content`). A green one counts as a staging release for later production starts. | none; naming one is refused |
| `production` (**Production**) | Promotes the archive of a green staging release, byte for byte, to the production target. | filled automatically, or the one you name |
| `staging-then-production` (**Staging first, Deployment on success**) | One run, two releases: the staging release of this snapshot, then, only if it passed, the same archive to production. | none: production promotes this run's own staging archive |

Production is never chosen automatically. A run started without an environment
releases to staging; no default, triage recommendation, automatic start or
schedule names `production` or `staging-then-production`. The three names keep
their meaning whatever the project calls its environments: they are matched
before any configured id, and the infrastructure check refuses a deployment
environment called `staging` or `staging-then-production` and a staging
environment called `production` or `staging-then-production` (a staging
environment called `staging` and a deployment called `production` are fine). Any
other deployment environment id still selects that production target, and with several production
targets `production` must name one by its id (`staging-then-production` then
needs a single production target).

**When releaseId is filled.** For `production` without a releaseId, the panel
fills it with the newest green staging release whose content is the content of
the project's development checkout. Green means the Deployment run to staging (or an
older Staging run) completed resolved, its release completed and every verifier
accepted it. Releases in open and archived (packed) issues are compared newest
first. The checkout is read the way that release's run snapshotted it (its
materialized links, excludes and nested repositories) and compared as a tree
identity of path, executable bit and content. A release records that identity on
its receipt (`content`); one recorded before identities existed is read from its
retained archive after the archive's hash is verified, and an archive that is
missing or changed makes that release unverifiable: it never matches. The fill
is part of the run's configHash, and the preview shows it ("Filled
automatically: <run> (<issue>)"); the start resolves it again, so a newer green
release appearing between preview and start asks for a new preview. A release in
a packed issue is extracted from the bundle into the run and verified against
its recorded hash before it is promoted.

**When the start is refused.** When no green staging release matches (a delivery
since the last green staging release, a hand edit in the checkout, or no green
staging release at all) the preview and the start are refused with: *No green
staging release matches the content of this project's checkout: run a Deployment to
staging (or 'Staging first, Deployment on success'), or name a releaseId.* Nothing is
reserved and nothing is spent (`NO_GREEN_STAGING`, 422). The start dialog then
offers the latest green staging release ("Use this release") or says there is no
green staging release in this project.

**Overriding it.** Name a releaseId (`runOptions.releaseId`, the dialog's
**Staged release ID**, or "Use this release"): that staging run's archive is
promoted instead of the filled one. It must still be a green staging run of this
project, and its archive must still have its recorded hash.

**Staging first, Deployment on success.** The run releases its snapshot to
staging, and the release operator and every occupied verifier assess it as for
any release. Only when the staging release completed and every one of those
assessments accepted it does the engine record the gate (`run.release.gate`) and
promote the same archive, verified against the staging receipt's hash, to
production (`runs/<id>/release-production.json`, `run.productionRelease`). The
same seats then assess the production release in their own phases (strategy
phases guarded by `when: release.mode == staging-then-production`). A failed
staging release, or any staging assessment that does not accept it, ends the run
(`release-staging-not-passed`) after the staging recovery policy; production is
never touched. A production release that fails, or that the verifiers or the
coordinator do not accept, is recovered under its own policy; a staging release
that passed its gate is not rolled back.

**The top-level supervisor** may preview any environment, but a production or
staging-then-production start is the operator's decision: it calls
`ask_release_authorization` with the preview, the panel writes the question
(project, issue, environment, releaseId) with the answers Authorize and Decline,
and `start_run` starts that preview only after the operator answers Authorize.
A Decline, an unanswered question, a plain `ask_operator` answer, a question
bound to another preview, issue, environment, release or configuration, and an
authorization that already started a run are all refused.

The deployment finds a named receipt only inside the same project, requires the
staging run and every verification seat to have completed successfully, verifies
the retained archive's hash and promotes those exact bytes. Newer development
files never enter that promotion. Run deployment separately for each production
container as needed.

An installation wires its targets to its own installed
[release procedures](../tools/releases/README.md). A thorough procedure
cold-checkpoints instance files and database state, rehearses restoration,
installs only the selected source and locked npm dependencies, and verifies
startup/tests; staging recovery can be automatic while production recovery stays
manual to protect subsequent customer writes. The target settings are in
`host-config/releases/<site>-targets.json`. Configuration and read-only
inspections do not deploy either instance.

## Full verification cycles

A full verification cycle verifies every project on its stage with its whole suite: the
changes delivered since the last cycle, together. **Every cycle is a run of the Full verification playbook**
(`playbooks/full-verification.yaml`, `server/full-verification-run.mjs`): no code path starts a cycle without one
(`startCycle` refuses `FULL_VERIFICATION_NEEDS_RUN`). These are the entrances, and each starts that playbook's run:

- **"Full verification now"**: the dashboard's and `/verification`'s button, which is `POST /api/verification/start`.
  The answer (202) names the run it started, `{run: {project, issueId, runId}, status}`; the cycle begins once the
  run has read its preview, and its record names the run (`record.run`).
- **An issue's start dialog** or its start API: the run is then held on that issue.
- **A number of deliveries**, only where the host settings set `fullVerification.afterDeliveries` above 0 (default 0):
  the engine starts the run once that many deliveries no cycle covered happened on one stage.

**A person starts a cycle, and the panel says when.** `fullVerification.remindAfterDays` (default 7; 0 turns it off)
after the last cycle that ran to its end began, whatever its verdict, the next one is due: Needs attention lists it, the
dashboard card says so, and each opted-in device gets one alert (docs/operator-alerts.md). The item stays until a cycle is
started. An interrupted or failed cycle moves no date, and an installation where no cycle ever ended is not reminded. The
top-level supervisor has no action that starts a cycle.

The button and the delivery count hold the run in the day's **cycle home**, `issues/<project>/.verification-<UTC date>-cycle/` (id
`verification-<date>-cycle`; `issues.js` `ensureCycleHome`), of the first project of the cycle's scope (else the first
project): like the Deployment run home beside it, it holds runs and is never an issue, and the issue page, the run routes
and the startup reconcile read it. The cycle's `trigger` names the entrance: `hand`, `deliveries`, or
`playbook` for the start dialog (older records may say `schedule` or `supervisor`). One cycle runs at a time: an entrance while a cycle
or a Full verification run is live is refused (409 `FULL_VERIFICATION_RUNNING`) before anything is reserved, and the
delivery check waits while such a run is being started or still previewing. There is no daily cycle any more:
`fullVerification.at` and `timeZone` are still accepted and start nothing.

**The Full verification playbook** runs the cycle as one run. While the cycle runs, its holder holds a live run like any
other.

- The run mirrors the record into `run.cycleRun`: the cycle's status, and a timeline of the playbook's five phases
  (close admission, wait for writes and drives, verify every stage, record changes and handle the outcome, open admission
  and resume), each with its state, times and what it holds. The run list, the run detail, the issue page (its phases
  instead of turns) and the run explanation read it. There are no seats and no steps.
- The **preview** (start dialog, `GET /api/playbooks/full-verification/preview`) and the **first timeline entry** carry
  what the cycle would verify (its scope), what changed since the last verification (the change list, read now, before any
  snapshot) and which live runs its freeze would pause (`wouldPause`: whole without any reading, i.e. in place, release,
  unreadable or unconfined; `mayContinue`: decided at the freeze). The command-line preview (`npm run preview`) carries
  neither the change list nor the would-pause list: only the panel process reads live runs. A change list that could not
  be computed (it has 2 minutes) leaves the preview startable, with a notice that says so: the cycle does not need it. A
  scope that cannot be decided is a blocking prerequisite, as the cycle itself would refuse it.
- **Live output** is the verification output feed for the run's own cycle (`GET /api/verification/output?cycle=<id>`),
  the same terminal as on the Full verification page. Each stage entry says where its output is; an entry with nothing
  driven (refused, derived, not run, verified through its instances) shows no terminal and says why.
- **Stop** interrupts the cycle (`interruption.reason: stopped`, `by`), exactly as its wait bound does: stage runs asked to
  stop, admission thawed, the runs it paused resumed, the instances destroyed by their drives. The run ends `cancelled`.
  A cycle that ended green completes the run (verdict through the run's result); red is `incomplete`; a failed cycle fails it.
- **A service shutdown** does not interrupt the cycle, as before. At the next start, reconcile settles the run as
  `cancelled` (never recovery-required, never auto-resumed), the cycle's own `recover()` marks it interrupted, and the run
  then carries that record.
- **Each project in the cycle's scope links to the run**: `GET /api/projects/:project/verification-runs`, shown on the
  project page; the run page links back to each project, and the Full verification page links to the run.

**Configure it** in the host settings (docs/host-config.md "Host settings"); every key is optional:

```json
{ "fullVerification": { "remindAfterDays": 7 } }
```

`remindAfterDays: 0` turns the reminder off. `afterDeliveries` above 0 makes the engine start cycles itself. `at` and `timeZone` (HH:MM and
an IANA zone, given together) are still accepted so existing settings load, but start nothing: the panel logs a warning at
start when `at` is set, and `timeZone` only dates the cycle record.

**The delivery count** (only where `afterDeliveries` is above 0) is per stage (a staging host, summing the projects that stage there)
and counts the deliveries to the source since `COVERAGE_BASELINE` (staging-coverage.mjs) that
no cycle has tested yet. A delivery stops counting only when a cycle entry of its project
ran the whole suite (`coverageEstablished`) on a snapshot taken after it: the entry lists it as
`covered` (the snapshot held its bytes) or as `indeterminate` (its paths were changed since, by
a person or a hand landing; the checkout as it stood was tested whole and no later cycle can
read it differently, so it is accounted for and the record keeps the distinction). A delivery
made after the snapshot (`notShipped`) and every delivery of an entry that never got to
its suite (refused, readiness failed, incomplete) keep counting. A stage whose latest automatic
cycle established nothing, or withheld a commit of the stage (`commitWithheld`), is held back
until as many deliveries again were made after that cycle began (`suppressed` in `GET /api/verification/latest`'s `deliveries`), so a stage that
cannot be tested does not cycle without end; a later cycle of any trigger that establishes
coverage for the stage and withholds no commit of it releases that hold too. Whatever the
cycle established, its leftovers do not start the next one: **a stage is also held while every delivery it counts was made before its latest automatic
cycle began** (the freeze of the latest cycle its own delivery count started), so those deliveries
stayed uncovered there. One delivery made after that cycle began releases it, when the count is
still at least `afterDeliveries`; no later cycle does. An example: an application's entry
established coverage, but the framework's derived entry did not, because an instance of its pool on another
host did not come up; the framework's deliveries keep counting and wait for a new one. Both
holds are on the engine's own start only: a hand start is never held. The panel counts after
each run's end and every 15 minutes, never while a cycle runs or admission is frozen. Only a
stage a cycle can verify counts. The staging pending list (staging releases) is a separate
reading and a cycle changes nothing there.

**What freezes and resumes.** A cycle freezes only the projects it verifies: those with a stage
it drives (`infrastructure.staging`, not declared verified through its instances), and the whole
module pool of each (its framework and every instance naming it; a pool with no driven stage is
not verified and stays outside), decided from one reading of the configuration when it starts and kept as
`scope` in its record. A run of any other project is never paused, never has a turn withheld
and is never refused a start, continuation, delivery, finalize or reconcile because of a
cycle. Within the scope a *writing* run (one whose playbook delivers, releases (staging,
deployment) or works in place, run-exclusivity.mjs `writesCheckout`) is either contained or whole.
A *contained* run, fenced in its own worktree with no link or writable mount into what the cycle
snapshots, goes on: its start is refused during a cycle when its base snapshot would write into what the cycle
snapshots (the project's repository or its Git store, both snapshotted, so in practice it waits for the end), its seat turns
continue, and it may be resumed, continued, finalized or reconciled; only its check drive on a
staging host the cycle drives on and its writes into a checkout the cycle snapshots wait, and they
go on by themselves when the cycle ends. A *whole* run is stopped as before: a run in place or a
release run (both write the checkout or the stage directly), and one whose turns cannot be fenced
on this host or whose links or mounts reach the snapshot. None of those starts, continues,
finalizes or reconciles, no seat turn of one begins beyond the one in flight, and live ones pause
at their next step boundary as `paused: full-verification` and resume when the cycle ends; a run
an operator had also asked to pause stays paused for that operator. An operator's pause is a pause
inside and outside the scope. Read-only runs (Analysis, Triage, inquiries) keep running and may
start. The cycle takes its snapshot once no whole writing run, no write into what it snapshots and
no drive on a host it drives on is in flight; it does not wait for a contained run's seat turns.
Whatever it waits for is bounded (`fullVerification.maxWaitMinutes`, default 240). Details are in
execution-contract.md "Full verification freeze".

**What runs, on a stage host with dynamic instances** (a project there declares
`testDrive.modules.instance`, project-infrastructure.md "The full verification on a stage
instance"): no run and no release. The cycle snapshots each project's development checkout as
it stands (always as a `working-tree` base, uncommitted deliveries included, whatever base the project's runs take; the framework composed with its application by the
instance's own `create`, as the modules tier does it), creates a dynamic instance of the
cycle's own from it (counted against `testDrive.maxInstances`, waiting for a free slot),
named `dp-fv-<yyyymmdd>-<n>-<h>`: the cycle id's date and ordinal and the first 8 hex characters of
the project id's sha256 (`dp-fv-20261201-1-8472569e` for `shop.example-project` in cycle `2026-12-01.1`;
instance-drive.mjs `cycleInstanceName`). The name applies to an entry driven on an instance of its own, depends
only on the cycle id and the project id, and has at most 30 characters after `dp-` (an ordinal of more than 9
digits throws), shorter than a run's 36, so the framework's longest Unix socket path under
`<instance root>/<name>/runtime/processes/` stays under its 107-byte limit; two project ids sharing those 8 hex
characters in one cycle is taken not to occur. The entry records both this name (`instance.name`) and the drive
id `fv-<cycle id>-<project>` (`driveId`: snapshot ref, directory, `DEVPANEL_RUN_ID`), which maps the name back
to its project;
runs the project's whole suite there (`modules.instance.fullSuite.test`) and, where the
project declares browser checks, its whole browser run (`fullSuite.browser`), then the
collectors, and destroys the instance however the drive ended. The base stage instance of
such a host is never released to, loaded into, restarted or written: a project on that host
without an instance of its own is refused (`HOST_HAS_INSTANCES`), one without a full suite too
(`FULL_SUITE_UNDECLARED`). The drive is compared with the latest green instance drive of that
stage: a failure already there is inherited, a new one is red. Tests the suite skips on an
instance by design (no network, no provisioned secret: the selftest report's skipped entries)
are listed as `notOnInstance`, neither failures nor passes. A project declaring
`testDrive.modules.browser` whose full suite names no browser run is `incomplete`: never green.

**What runs, elsewhere.** One Deployment run in environment staging for each configured stage: a
project's `infrastructure.staging`. The candidate is the project's development checkout as
it stands (the strategy's `working-tree` base). After the staging release the engine drives
the project's full check tier on the same snapshot and compares it with the previous green
cycle of that stage; a new failure blocks the run. The runs live in the project's run home
`issues/<project>/.verification-<date>/`, which is not an issue, and the runs themselves change,
deliver and open nothing. A green cycle release counts as a green staging release (production
promotion, staging coverage).

In either mode, stages on one staging host go one at a time and hosts run side by side. A project with
no infrastructure, or whose staging declares `fullVerification: instances` (a framework
verified through the applications that deploy it), is recorded as verified through its
instances. A stage that cannot be verified (a missing release target, `TARGET_MISSING`, or
another refusal) is a red entry with the refusal.

**What the outcome does.** When the runs have settled, and before admission reopens, the
cycle acts on its verdict:

- **Every stage green: the framework's minor version steps, then its instances follow.**
  For each framework (a project that another project's `projects/<id>.yaml` names as
  `framework:`) whose whole pool is in the cycle's scope (a pool with no staged member was not
  verified and is not checkpointed: `outcome.bump.notVerified`), the framework's `checkpoint` action runs with `--minor` (0.4.x → 0.5.0),
  then the `checkpoint` of each instance naming it, in id order: framework first, one at a
  time, each to its end. The record keeps each step's operation, status and version
  before and after (the project's root `version` file, else its `package.json` version).
  The first step that does not complete (a failed or interrupted script, another action
  already running on that project, no `checkpoint` action) stops the chain: no later
  action runs, and the record names the failure and what was not run. A cycle whose
  projects name no framework bumps nothing and says so. An instance is in the chain only
  when its project file names its framework (`framework: <id>`); see
  project-infrastructure.md "Project actions: checkpoint.sh". Before the chain every green
  entry's checkouts are snapshotted again: a pool any of whose checkouts moved since its
  snapshot runs no checkpoint at all, and every commit a checkpoint makes is compared with the
  tested bytes (execution-contract.md "A green cycle commits only what it tested").
- **Any stage red: no action runs, and one issue opens per red project**, named
  `Full verification <date>: <project> red on <stage>` (`configuration` when its
  configuration could not be read). Its report names the cycle, the stage run and its run
  home, why the stage is red (run status, release, the refusal, the full check's gate and
  the selftest comparison) and its failing tests, each with its basis (`new`: not in the
  previous green drive; `unjudged`: no comparison could judge it, for example without a
  previous green cycle, which for a failed command means the failures its own output names,
  read by the parser the baseline comparison uses; `command`: a failed command whose output
  names no failure. Whatever the basis, the failures a failed command's output names come
  first: a whole-command result of the comparison, such as "passes on the base", is kept as
  context beside them and stands alone only when the output names none) and a log
  excerpt (the test's selftest-report entry, else the lines around its name in the
  command's log, else the command's stderr tail, at most 2000 characters each). The body
  shows the first 30; every failing test with its excerpt is in `failing-tests.md` on the
  issue's report step (split into `failing-tests-<n>.md` parts when it would exceed the
  attachment limit). `openedBy.from` names the cycle (`via: full-verification`, `cycle`,
  the run). Every red cycle opens its own issues: a later cycle of the same date is named
  by its id in the date's place (`Full verification <id>: …`), since an issue id is the
  beginning of its name and opens once a day.
- **No stage verified** (`no-stages`): nothing runs.

An `incomplete` entry counts as red. Admission then reopens, whatever the outcome was, and the paused runs resume.

**What the top-level supervisor is told.** When a cycle ended it gets a `verification-ended`
event, which always wakes it: the verdict, what the outcome did (the checkpoint chain or the
issues opened), the record's path and, per project, its stage, mode, instance, evidence
directory, the delivered runs it covered and those still counting. The cycle resolves no
issue; settling one whose only open item was a pending live verification is the supervisor's
decision, from that evidence, which it reads with `get_verification_file` (read-only, confined to
`issues/.verification/`). A cycle that ended while nobody could be told (the service stopped and
recovery marked it interrupted) is told once the supervisor exists, once (`announce` on the record).

**What is kept.** An instance drive's directory, `issues/.verification/<date>/<cycle id>/<project>/`,
keeps what the instance produced after it is destroyed: every command's log and output (the
selftest report, the project log, the browser-check report, as the collectors print them) in
`checks/full-verification/`, and `drive.json` (the drive and its comparison, which the next
cycle compares with). The entry names it as `evidence` (`dir`, `files`, the report, browser and
collector commands).

**Where the record is.** Each cycle writes `issues/.verification/<date>/cycle.json` at
every step: `id`, `trigger` (`schedule`, `hand` or `deliveries`, with `deliveries`: the stage, its count, the threshold and the runs), `by`, `schedule`, `state` (`frozen`,
`running`, `outcome`, `resuming`, `ended`, `interrupted`, `failed`), `frozenAt`, `seatsIdleAt`,
`startedAt`, `endedAt`, `verdict` (`green`, `red`, `no-stages`: any red entry, a project whose
configuration cannot be read included, makes it `red`), the runs it waited on,
and one entry per project: its stage and host, `runId`, `status`, `release`, `check`
(result, gate, baseline cycle, new failures, `failingTests` with their basis, the selftest
comparison's verdict and reason, the drive's files and their hashes), `verdict`,
`startedAt`, `endedAt`, `durationMs`, or `verifiedThrough: instances`, or a `refusal`; `coverage`
(the delivered runs its snapshot `covered`, `indeterminate`, `notShipped`) with `snapshotAt` and
`coverageEstablished`; and for an instance drive `mode: instance`, `driveId`, `instance` (name,
root, slot, waits, create/start/ready times, `destroyed`), `snapshot`, `suiteRan`, `browser`,
`evidence`, `check.notOnInstance`, any `incomplete`. `protectedHosts` names the hosts with
dynamic instances and who declares them. The
runs it resumed, those left paused for an operator and the refused resumes are listed too,
and `outcome`: `bump` (`chain` with each step's project, args, operation, status and
versions, `versions`, `failed`, `notRun`, or the `reason` nothing ran) or `issues` (per red
project: `name`, `issueId`, `runId`, `failingCount`, `attachments`, any `error`), or a
`reason`. An earlier cycle of the same date is kept as `cycle.<n>.json`. The dashboard and
`/verification` show the latest cycle with its outcome (`GET /api/verification/latest`, with `afterDeliveries`); "Full verification
now" is `POST /api/verification/start`, which starts the Full verification playbook run.
