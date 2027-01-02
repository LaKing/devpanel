# Execution contract

The current tactical playbook model is documented in [Tactical playbooks](tactical-playbooks.md). It supersedes the legacy catalogue and single-auditor workflow described below for new runs.

What a run is, when an issue may close, and what happens when things go wrong.
Milestone 1 defines these; later milestones implement them.

## Layers

| Directory | Holds | Edited by |
|---|---|---|
| `harness/` | runtime adapters | developers |
| `roster/` | concrete models bound to a harness | operators |
| `strategy-templates/` | algorithms: roles, phases, review rules, prompts, and the intents they offer | operators |
| `playbooks/` | named bindings of a strategy to participants, with a default intent | operators |
| `schemas/` | the contracts all of the above must satisfy | developers |

## Strategies, intents and playbooks

Three things decide how a run behaves, and they are deliberately separate:

- A **strategy** is the shape: roles, phases, loops, review policy, completion.
  There are two — `author-auditor-pingpong`, whose deliverable is a
  fingerprinted candidate, and `analysis`, whose deliverable is a document and
  which fingerprints nothing and delivers nothing (`delivery: none`; closure on
  the coordinator's confirmation plus no outstanding blocking findings).
- An **intent** is a prompt overlay for one kind of work, at
  `strategy-templates/<strategy>/intents/<id>.yaml`: guidance keyed by step id,
  appended to that step's prompt under `## Intent: …` whether the prompt is a
  template or coordinator-authored. It changes what participants are told to
  look for and what counts as done. It never changes the phase shape, roles,
  review rules or completion policy. Guidance naming a step the strategy lacks
  is a load error. The change strategy offers `feature`, `bugfix`, `refactor`,
  `hardening`, `performance`, `tests`, `maintenance`, `docs`, `prototype`; the
  analysis strategy offers `research`, `requirements`, `spec`, `breakdown`,
  `review`, `triage`, `changelog`.
- A **playbook** binds a strategy to participants, budgets, check requirement,
  closure authority and a default intent. A run may choose another intent of
  the same strategy through `runOptions.intent`; an unknown one is refused at
  resolution. Three choices are kept distinct on the wire: the option omitted
  (the playbook default applies), `null` (no overlay at all), or an id. The chosen intent is snapshotted with its hash and contributes
  to the config hash, so a preview and a start agree on it.

The playbook catalogue (analysis, triage, implementation, plan-and-implement,
deployment, prompt) is described in `docs/tactical-playbooks.md`.
The pingpong playbooks (`standard-change`, `tight-change`, `careful-change`,
`prototype`, `review`) were removed on 2026-09-25; the `author-auditor-pingpong`
and `analysis` strategy templates remain for snapshotted runs.

Hotfixes, deployment, incident response, database migration, merge-conflict
resolution and release preparation are not playbooks: they act on a live system
or a shared branch, which the worktree model does not cover until delivery can
commit and merge and checks can run. Until then they are operator procedures,
possibly informed by an `analysis` run.

Human-authored configuration is YAML; machine-written state is JSON. A playbook is
**resolved and snapshotted** at run start, so editing one never alters a run in
flight.

## Storage

Steps stay flat at the issue root and numbering continues across runs. A step
folder contains **only** `response.md` — the agent's response, nothing else.
Everything the engine needs lives outside it.

```
issues/<project>/<date>-<name>/
├── issue.json                  status: open | resolved | abandoned
├── 000-triage/response.md
├── 001-plan/response.md
├── 002-audit-plan/response.md
├── 003-revise-plan/response.md
└── runs/
    └── <run-id>/
        ├── run.json            status, participants, sessions, step map, approvals
        ├── resolved-playbook.json   the snapshot this run actually executes
        ├── outputs/003.json    structured agent output, kept out of the step
        ├── artifacts/          patches and delivery artifacts
        └── events.jsonl        append-only transitions
```

Issue status and run status are separate. An issue stays **open** while a run is
paused, blocked, failed or cancelled. `run.json` is what maps a step back to its
run, participant, phase, round and attempt — the flat numbering carries no such
information on its own.

State is persisted **before** the corresponding socket event is emitted, so a
reconnecting client reconstructs progress from storage and never from the stream.

### Coordinator decision context

The initial `000-report/response.md` is issue input, not an unclassified agent
response. Evidence capture prioritizes it and recent notes while still excluding
known agent turns. Every tool-free coordinator turn receives frozen excerpts of
the initial report and newest notes, with explicit omissions and truncation;
later edits to the live issue do not enter the run implicitly. Explicit scope and
decision records determine precedence, not folder order alone.

Validated structured worker reports are delivered whole to the coordinator,
including the verdict, revision, findings and prior-finding dispositions. Narrative
budgets may bound reader-capable workers' excerpts but cannot remove structured
decision evidence from a seat that cannot retrieve it. Duplicate response prose
is omitted. Invalid outputs remain invalid, and the normal same-revision approval,
check and closure requirements still apply.

## Revision fingerprint

A candidate's identity. Deliberately **not** a git diff, which omits untracked
files, and **not** a commit hash, which misses uncommitted work.

It is a canonical `sha256` over the complete deliverable content set: every path
with its mode and content hash, sorted by path, with **deletions recorded
explicitly** so removing a file changes the fingerprint. The base commit and the
exclusion globs are recorded alongside, so a fingerprint computed over a different
scope cannot be mistaken for the same candidate. The workspace projection leaves out
tooling mount targets and the fence's own stubs (read-only empty files at the listed
paths the base does not hold, [source-integrity.md](source-integrity.md)). A
candidate's fingerprints also leave out the project's generated files
(`workspace.generatedFiles`, git-worktree runs: untracked, git-ignored, marked files
under the named directories that the baseline does not hold), by the same predicate
the review patch and path overlap use, so delivery stages exactly the approved
revision (project-infrastructure.md "Generated files").

Everything binds to it: an approval names the fingerprint it examined, a check
result names the fingerprint it ran against, and closure names the fingerprint it
closed on. **Any subsequent modification produces a new fingerprint and invalidates
the previous approval and checks.** They are never carried forward.

Immediately before delivery the fingerprint is re-derived. If integration changed
the candidate — a rebase, a conflict resolution, anything — approval and checks are
stale and must be renewed.

**Rule, not just algorithm.** A fingerprint records the *rule* it was computed
under (`rule: exec-bit` today; revisions without one were computed under the
legacy `posix` rule that recorded every permission bit). A rule change is not a
content change: when closure finds the re-derived fingerprint differs from the
approved revision *and* the approved revision was recorded under an older rule,
it fingerprints the workspace under that older rule too. If that reproduces the
approved revision exactly, the bytes are what was approved and only the name is
stale: the revision is re-expressed under the current rule (`revisions[]` gains
an entry with `migratedFrom`), and approvals, checks and the confirmation are
carried to the new name because they examined these very bytes. Anything that
differs under the old rule is real drift and is treated as such.

## Revisions are engine-owned

The engine fingerprints the workspace after every turn that `recordsRevision`
and records the result on the step. Nothing an author says can set it. What an
author *can* answer is where it started: the turn is told the current revision
("Current revision: …", or "No candidate exists yet" on a first implementation)
and echoes it as `authorArtifact.basedOnRevision` (`null` when none). An echo
that names a different revision is a protocol failure, repaired once — the
author worked from something other than what it was given. The old `revision`
field, which asked the author to echo a fingerprint that did not yet exist, is
gone.

## Usage is per turn, per provider

Every step records `usage` as the adapter reported it, with the provider's
categories kept apart — `inputTokens`, `outputTokens`, `cacheCreationTokens`,
`cacheReadTokens` — and `tokens` derived by that provider's semantics (Anthropic:
all four summed, since cached input is still input the model read; OpenAI:
input already includes the cached share). `costUsd` is kept when reported.
A step without one is estimated from its model's roster price, frozen into the
snapshot's participants (`runtime/call-cost.mjs`), and `step.cost` says which:
`{basis: 'reported', usd}`, `{basis: 'estimated', usd, model, source, asOf,
rates, tokens, tokensBasis}` or `{basis: 'unknown', reason}` (`no-pricing`,
`no-token-counts`, `unproved-baseline`). Estimates sum into
`budgets.used.estimatedCostUsd` and `costEstimatedSteps`, never into `costUsd`;
only steps that are neither are counted in `budgets.used.costUnknownSteps`. A
running total (below) is priced only on a fresh session, or on a resumed one
whose previous committed turn left a clean baseline (complete counters, same
session, no reset): the seat's baseline is taken off at each launch and given
back only when the attempt provably never started. Historical steps are not
repriced. Two
runtimes report **running totals** on a resumed session rather than the
invocation's own usage, and the adapters turn those back into per-invocation
numbers by subtracting the totals recorded on the session descriptor after the
previous turn: Claude's `total_cost_usd` since CLI 2.1.277 (a headless resume no
longer starts the session total at zero; the version is read from the stream's
`init` record, older or unknown versions are taken as reported), and Codex's
`turn.completed.usage` token counters on `exec resume`. The value the runtime
printed stays on the step as `costReportedUsd` / `tokensReported`, and
`costBasis` / `tokensBasis` says how the number was derived: `reported`,
`first`, `delta`, or `reset` when a total went backwards and the reported value
was taken whole. A descriptor written before totals were tracked over-counts
its next turn once and is exact from then on. Usage is
written onto the pending invocation before the step is committed and adopted
from the runtime's ledger on recovery, so a turn that finished while the engine
was down is not counted as free. The token budget is checked against provider
totals.

## Reviews

The engine records each review round it has decided and moved past on `run.reviewRounds`, once
(`engine.mjs` `recordReviewRounds`, at the top of every pass of the main loop, after the loop and before a
rethrow): keyed `<windowResetAfter|-1>:<phase>:<round>`, with each seat's verdict, the round's blocking
findings as the loop weighed them (deferred prior findings included) with their locations, and a per-loop
`nonApproving` count across restart windows. A round is decided only once every seat, repair and same-round
re-review is behind it, its own check has a result and no check runs on the revision it reviewed; a
`checks-failed-unchanged` stop records its round as not approved, an inconclusive check records none. Rows are
append-only. A run first loaded by code that records rounds keeps the keys it had already decided in
`run.reviewRoundsBaseline` and never records them. A newly recorded non-approving round is handed to the
top-level supervisor, and the engine waits at most 15 s for it before its next step (top-level-supervisor.md
"When a review loop does not converge"); recording and admission decide nothing and never fail the run.

An auditor returns `approved` or `changes-needed` with findings. Each finding
carries a severity and an explicit `blocking` flag. The strategy defines what
counts as **substantial**; only substantial findings keep a loop going. Outstanding
findings are the substantial ones from the latest review *of the current revision*,
recomputed rather than accumulated, so a withdrawn finding disappears.

An unparseable or self-contradictory result is a **protocol failure, not a review
finding**. It triggers bounded protocol repair — the same participant is asked to
restate in the required shape — and on exhaustion the run enters `blocked` for a
human. It must never fall through to `changes-needed`: that would send the author
into correction rounds against a formatting failure.

### Reviewers of one round run concurrently

The occupied reviewers of a consensus round examine the same revision against the
same context and none reads another's verdict from that round, so the engine runs
them at once (`reviewPolicy.concurrentReviews: false` keeps them serial). The
round's consensus is folded only after every one is recorded; a seat that fails is
awaited with the others before the run records anything. Replay is unchanged:
steps are matched by phase, step and round, not by position. All run-state writes
of one engine (run.json, events, journal reads) go through one queue, so
concurrent turns cannot reorder a snapshot or read a half-appended event.

### Checks run beside the reviews

After a revision is recorded its checks start in the background and the review
turns run meanwhile (`checks.concurrent: false` runs them first). Reviewers are
told the result is pending. Every other turn — a coordinator brief or
confirmation, closure — waits for the result. A **failed** check on the revision
a round reviewed makes that round `changes-needed` even when every reviewer
approved, so the author gets another round as when reviewers saw the failure
first; `unavailable` is not a failure of the candidate and is left to closure's
requirement. A failure whose every failed required command is baseline-known
(below, "Inherited check failures") counts as passed here and at closure:
it costs no round. Every outcome is also appended to `run.checkHistory`, because
`checkResults` keeps only the current revision and replay must still know an
earlier round's revision failed.

A target with `timing: approved` (the default for a project's staging test
drive) does not run beside the reviews: a revision is checked only once every
reviewer approved it. The planner returns `{kind: 'checks'}` for an approved
round whose revision has no result yet; the engine runs the checks and plans
again, so a failure still sends the author another round. Revisions the
reviewers send back are not test-driven, with one exception: a criterion only
the check can prove would otherwise deadlock the loop (the auditor withholds the
approval that would run the check). A reviewer marks such a finding
`awaitsCheck: true`; when every substantial finding of a round is so marked and
the revision has no result yet, the planner returns `{kind: 'checks'}` for it
anyway. It happens once per revision: the recorded result (`checkHistory`)
answers on replay. Once the full drive of that revision has a result that is
not a failure, the planner asks each reviewer whose findings awaited it to
review the same revision again in the same round (a step with `recheck: <revision>`,
its attempts numbered on their own), with the drive's result, gating, baseline
comparison and selftest report summary in the prompt. No author turn runs and
no round is spent; the new verdicts replace the reviewers' earlier ones and
decide the round. It happens once per (round, revision): the recorded re-review
answers on replay, even when it again awaits the check. (A drive that ignored an
unstable failure has a re-review of its own, per drive: "Unstable selftests".) A failed drive gets no
re-review: it makes the round `changes-needed` as above. A passed drive
approves nothing by itself, so closure still needs an approval and a passing
check on the same revision.

The modules tier runs beside the reviews by default; with
`testDrive.modules.timing: approved` it waits as any `timing: approved` target
does ("The modules tier", "Modules timing approved" below). What a round waits for,
then: under `every-revision` each recorded revision is driven while its reviews
run, and the round is decided once both are recorded; under `approved` the drive is
decided on the findings the round's reviews hold when the engine decides whether to
launch it: it starts when every occupied reviewer approved, or when every substantial
finding is `awaitsCheck`. A round whose reviews hold any substantial finding of their
own waits for nothing: the author's next turn begins at once and that revision is not
driven. A drive started for an all-`awaitsCheck` round makes nothing approved: the
seats review the same revision again with its result, and that re-review may still
reject it, so a revision can be driven and then rejected in one round. A failed drive
returns the author. The last allowed round with findings of its own beside an
`awaitsCheck` one is not driven either (`driveNotRun.reason: rejected-round`). On the undisturbed path, that is; when a run is recovered (an integrity quarantine restored, a restart), a restored candidate is driven at the next drive entry as before, so a revision its round rejected may be driven again. That drive approves nothing: a recorded blocker and a failed drive are never discarded, and closure reads the checks as before.

The last allowed round is the one more exception, so that no run exhausts on
revisions whose drive never ran (except under modules `timing: approved`, where a
final round with findings of its own beside an `awaitsCheck` one gets no drive and
records `driveNotRun.reason: rejected-round`, as above; this paragraph describes every
other `timing: approved` target and a tiered target's full drive). "Last" is read after the extension below, so it
reflects Resume, Continue and an extra round. When that round's audit holds any
`awaitsCheck` finding, with or without other blocking findings, and the revision
has no full result, the planner returns `{kind: 'checks'}` before the loop is
declared exhausted, even if the revision's smoke failed. With other findings beside it there
is no re-review, since the author answers next: the result stays on the record,
`checks.latest` carries it for the next brief and author (with `failedSmoke` when
the smoke failed; a passed drive otherwise supersedes that failure, since the full
tier contains the smoke commands), and the next audit gets it as
`checks.latest.previousDrive`. That is evidence about an earlier revision: it
settles no gate and no closure, and approving still drives the new revision. Resume
still grants one round. Rounds still count: a round whose findings all await
the drive and whose drive fails is a round the author answers.
A run that cannot have a drive ends `rounds-exhausted` all the same, its
explanation saying no drive could run: an in-place run with optional checks
records `not-run` in `checkHistory`, and one with no drive configured records
`run.driveNotRun`, which settles no gate and asks for no re-review. A worktree
that no longer holds the revision when the drive starts (a writer outside any seat
turn) also records `not-run`; no drive of those bytes is possible.

Every seat's `checks.latest` carries `timing` saying the checks wait
for approval, and a triage that writes the first brief (`firstHandoff`) is told
the same, so either brief names the criteria only they can prove and the
author does not hand over unchanged revisions to wait for them. Only a revision made inside a loop
with an occupied reviewer seat waits (every reviewer seat empty: nobody would
approve it); one from a phase without such a loop (the Prompt
playbook) is checked at once. A check that cannot run there
(in place, quarantined) is recorded as `not-run` and closure judges it.

A target with **tiers** (`tiers.smoke`, a list of its command ids) is both:
its smoke tier runs on every recorded revision beside the reviews, as above, and
its full drive (the whole target) waits for approval, as `timing: approved`
does. `maybeRunChecks`/`startChecks` run one tier per call, idempotent per
(revision, tier); `checkResults[]`, `checkHistory[]` and the `checks*` events
carry `tier` (a record without one is a full drive). A failed smoke on the
reviewed revision is the failed-check path: `changes-needed`, another author
round, and no full drive for those bytes, except on the last allowed round with
an `awaitsCheck` finding (above). Otherwise the planner returns `{kind: 'checks'}`
only when the round approved, the revision has no full result and its smoke did
not fail. Closure, the closure confirmation's check evidence, refresh-checks
and a reconciled candidate's revalidation (or the result it carries over inert
drift) use the **full** drive only; with only
a smoke result the check is `unavailable`, which blocks under `required`. A
smoke never stands in for the full drive. `checksOnlyBlock` reads the newest
check of either tier, so a smoke failure on an approved revision is a
checks-only stop, and refresh-checks reruns the full drive.

A target may also declare **`tiers.targeted`** (`smoke` stays required): named
selftests on a repair revision, in place of that revision's smoke
(`runtime/targeted-tier.mjs`). The names come from two records, never from a
finding's text: the failures an earlier revision's latest drive gated on
(`checkHistory[].namedFailures`, its new and unjudged selftest failures; when every
reviewer approved, a failed check is the only open finding there is) and
`failingTests` on the open blocking findings. A run's first revision is never
selected, nor is a revision that already has a drive. The decision is made once per
revision and kept in `run.targetedSelections`, so a restart does not decide again.
With no name, any unusable one (a suite-level entry, a control character, a leading
`-`, over 200 characters) or more than `maxTests`, the smoke runs and its record says
why (`targetedDeclined`): a partial set would not prove the repair.

The audit of that revision waits for the result, which it reads in `checks.latest`
with `tier: targeted` and `targeted.tests`. A failure is the failed-check path, as a
smoke's: another author round and no full drive for those bytes, except on the last
allowed round (`checks.latest.failedTargeted` then keeps it in sight) and for a
tree-wide failure on the modules tier ("The modules tier"). A passing
drive whose selftest reports do not show every named test as run is `unavailable`
(`targeted.missing`): a filter matching nothing proves nothing. A test that ran and
failed is a failure, not a missing test.

A name the tester failed with `no running thread reported this test` did not run
(`unregisteredTests`). No such test is registered when the drive completed, its report
holds no failed suite-level entry (a thread that crashed, timed out, was busy or never
started), the entry states neither thread nor module and no earlier drive of the run reported the name.
An entry that states its thread is that test's own failure, whatever its text says.
An unregistered name is in `targeted.dropped` with the reason, on the check, its history and the
`checks` event. It is neither a failure nor a pass. With no other failure the result is
`unavailable`, so an approved revision still gets its full or modules drive, and only that
drive can satisfy the gate. Later revisions leave the name out where a finding still gives
it (`targeted.leftOut`, or `targetedDeclined.reason: unregistered-names` when none is
left). When the drive does not show whether such a test is registered, the name is in
`targeted.undecided` with what speaks against dropping it, the gate's reason says so, and its failure stands. An undecided name that only
findings gave leaves the selection when none of them is open any more.

**A targeted result
never counts for closure**: every reader of the closure evidence takes the full tier
only, so approval still drives the whole target, from scratch, since no smoke kept an
instance (`continuation.reason: smoke-not-kept`). A targeted drive is a target of its
own: its `targetKey` holds the filled names, so a pass cannot make a full drive's
failure read as unstable on the same bytes, and it has no eager base and no
baseline-cache entry; a base of the same names runs only when a comparison needs it.

When a full drive gates `failed` on a revision whose targeted drive gated `passed`,
`run.targetedMisses[]` and a `targeted-missed` event name the revision, the targeted
drive (`dir`, `tests`) and the full drive (`dir`, `reason`, `failures`). Run metrics
read `targeted` (`drives`, `passed`, `failed`, `unavailable`, `confirmedByFull`,
`missedByFull`), with totals per group, to measure the trade-off: the tier saves a
full drive on a repair that does not work, and a repair that works pays for the
targeted drive and a full drive that cannot continue a smoke.

The full drive of an SSH target **continues** its smoke's running instance when
the smoke passed the gate on its first attempt and has a service
(`continuationPlan`, baseline-cache.mjs; `tiers.continueSmoke: false` opts out).
The smoke then leaves its services and candidate running (`result.kept`, then
`run.keptInstance`, persisted so a restart can still continue), having proved no
command unit remains, its services active and its candidate unchanged; anything
short of that takes the ordinary end, with the reason in `instanceNotKept`. Its
services are started with `lifetimeSeconds + tiers.keepSeconds` (default 1800),
and a transient timer on the target removes the instance after `keepSeconds`,
armed before the instance counts as kept. Continuing is proved on the target
under the launch lock: the timer still waiting (then disarmed), both directories
present, each service `active` with the `InvocationID` recorded when it was kept,
and the listing showing no modified, deleted or reappeared candidate path. The
rebuild and fingerprint of the revision happen as for any drive. A service's
`startedMarker` is not waited for again: the carried start passed under that rule,
and the `InvocationID` proves it is the same start (project-infrastructure.md "When
a service counts as started").

A continued drive walks the whole `commands` list in declared order under the
ordinary skip rules, and only does not execute what the smoke ran: that record is
carried (`fromSmoke`) with its log and stdout, so comparison, gating and closure,
none of which read `continuedFrom`, get what a fresh drive with those outcomes
would leave. After a failure, a smoke command a fresh drive would have skipped
reads as not run: it is in `result.skipped`, its smoke log is named in
`continuedFrom.notCounted`, and a skipped smoke service is stopped before the
finalizers. Every finalizer runs. The base drive stays a from-scratch drive.
`continuedFrom` also lists `smokeRun`, `ran`, `outOfPosition`,
`declaredBeforeServices`, `smokeRunDurationMs` and `keptForMs`; `durationMs` is what
this drive really ran. A continued report command leaves no second line in the
selftest history: one execution is one line.

Any failed proof discards the instance and the same drive runs from scratch,
recording `continuation: {continued: false, reason, detail}`, as does a full drive
with nothing to continue. Reasons: `opted-out`, `local-target`, `no-service`,
`smoke-not-kept`, `smoke-retried`, `refresh`, `retry`, `revision-changed`,
`target-changed`, `expired`, `instance-gone`, `service-not-active`,
`unit-identity-changed`, `candidate-changed`, `unreadable`. Only the first attempt
keeps or continues: every retry runs from scratch, a refresh and a reconciled
candidate's revalidation too. A kept instance is discarded when the planner wants
anything but the full drive or another review of the round, when the smoke did not
pass the gate, and when `drive()` ends however it ended (`run.discardedInstances`
and an `instance-discarded` event; a failed discard decides nothing and leaves the
timer armed). A panel that never returns leaves it to the timer.

**Limitation (recorded decision).** A command declared before a smoke service runs
after that service started, so the service never saw its effect. If the service
depends on it at boot, or it needs the service down, the later commands test a
service the declared order would not have produced; validation sees shell text and
cannot tell. A false failure corrects itself through the from-scratch retry; a
false pass does not, and counts as a full result. Such commands are named in
`continuedFrom.declaredBeforeServices`, in preview and to the auditors; an affected
target sets `tiers.continueSmoke: false`. A finalizer also runs for real, so one
that does not `join` can read files a skipped smoke service wrote.

A **failed** check runs again on the same revision before it counts
(`target.retryFailed`, default 1, 0 to 3). Each earlier attempt is kept on the
result as `attempts`, a `checks-retry` event is written, and a pass after a
failure is marked `flaky: true`; reviewers see both in `checks.latest`. Only a
valid pass replaces a failure: a retry that could not run (`unavailable`) is
recorded and the failure stands. Each attempt keeps its command records, so
`get_check_log` reads an attempt's logs by its directory. A seat
cannot rerun a check, and no operator answer can let it: the rerun is the
engine's.

A drive that **passed** but whose selftest report names failures the base does
not have (`baselineComparison.selftest.verdict: new-failures`) fails the gate
too, and runs once more on the same revision under the same allowance
(`runtime/selftest-retry.mjs`; the event carries `reason: new-selftest-failures`).
Only a test that fails in both drives counts as new. When none does, the second
drive replaces the first, marked `flaky`, with the first kept in `attempts`
beside the `newFailures` it named, and its comparison cleared of the one-drive
failures, which stay listed as `selftest.flakyFailures` (a different unstable
test in the second drive does not fail it). When some do, the first stands with
`selftestReproduced: true` and `newFailures` narrowed to those, the rest listed
as `flakyFailures`; only then does the author get a round. A failure history
classifies as unstable (below, "Unstable selftests") is out of `newFailures`
already, so it asks for no second drive.

Neither retry runs when an earlier revision of the run already answered it
(`runtime/selftest-retry.mjs`). The result then carries `retrySkipped`, shown in
`checks.latest`, with a `checks-retry-skipped` event beside it. What the decision
reads survives a new revision as `checkHistory[].retryEvidence`. An earlier
revision counts only for a drive of the same target (`targetKey`: a smoke and a
full drive are different targets) and on a revision other than this one (a refresh
reads the other revisions like any drive, never its own); a reconciled candidate
has another base and reads no history. An older record without the evidence is a first occurrence.

- **`selftest-reproduced-earlier`**: every new failure was named by both drives of
  an earlier revision. `selftestReproduced` from a retry comparison that was
  `not-made` named no test twice and does not count; any other new failure means
  the retry runs.
- **`failed-same-way`**: every failed required command already stood failed on an
  earlier revision the same way, and the base known at the decision passed it. The
  same way is the same command with either `timeout-no-output` (timed out having
  printed nothing but the systemd-run and ssh status lines and the launcher's fence
  notices) or the same crash
  signature (`failureIdentities`, baseline-failures.mjs: a core-dump signal and the
  command's distinct crash lines, numbers and hex ids replaced). A failure a retry
  cleared on the earlier revision is not one: that is instability. A base not driven
  yet is not driven to decide this; like a base that failed the command too, it
  leaves the retry to run.

When every reviewer approved a revision, its check failed, and the author's
next answer is the **same revision**, the loop stops as
`checks-failed-unchanged` instead of replaying the recorded failure until its
round cap: no further round could change it. A run stopped that way, or by
`rounds-exhausted` with every occupied auditor approving its latest revision and
that revision's latest check not passing (`checksOnlyBlock`, run-control.mjs;
a check of baseline-known failures only counts as passing, so such a revision
closes instead of stopping here),
offers refresh-checks (below) to rerun the checks on that candidate once a flaky
or environmental failure is fixed, and Continue (`checks-failed-unchanged`) or
Resume (`rounds-exhausted`) for another author round.

A check that fails the gate **only** because its comparison base did not finish
its selftest run (the selftest comparison is `not-made` with `baseUnfinished`,
and without it the check would pass: `inconclusiveBase`, baseline-failures.mjs)
says nothing about the candidate. On a revision every reviewer approved, the
loop stops as `checks-inconclusive` at once: no author round, since no source
change answers it. When the reviewers have findings of their own, their round
goes ahead, but the check is not counted against the author. Such a run is a
checks-only block: refresh-checks drives a fresh base (an unfinished one is
never held or cached) and reruns the candidate's checks; Continue gives the
author a round anyway; Resume is not offered, as replay reaches the same stop.
The check history marks such a check `inconclusive: true`.

The corresponding modules case is a drive whose every command
passed and whose readable reports name no failed test, gated only because a
selftest report could not be read or was never shown (`unreadableReportOnly`).
It still blocks, since a pass nobody could examine proves no test, but it stops
the same way and for the same reason: `checks-inconclusive`, no author round, the
explanation naming the unreadable report and that no test is known to have
failed. Named failures normally go to the author. A module comparison that
could not run is another reason to stop for fresh checks. Its original failure
remains visible and blocks delivery. It consumes no author round and breaks
the repeated-failure sequence. A separate failing subscriber or hook still
needs attention.

A drive that tested nothing is that case with its own name (`testedNothing`,
baseline-failures.mjs): no module or core directory was affected, so the drive ran
no test command, no selftest ran and no report was read (`modulesSelftestFailures`
marks its unread entry `testedNothing`; an older record is read through its empty
`modules.tests`). It gates and stops the same way, but the gate's reason, the
closure's `checks.gate` (with `checks.testedNothing`), `checks.latest.modules`
(`testedNothing`) and the run explanation say that nothing was tested, worded apart
from a failed test, an unread report and an unfinished base. A revision whose change
set is empty is recorded like any other (engine.recordRevision), and with no triage
module it is this case; preview and readiness say so before a start
(top-level-supervisor.md "Readiness", `modulesCoverage`).

### The modules tier

On a Boilerplate project (one with `infrastructure`) every playbook that records
revisions resolves its check target to the **modules tier** (`modulesTarget`,
`tier: modules`, `timing: every-revision` unless the tier declares `timing:
approved`), never to the smoke/full drive, which stays on the project for the full
verification (docs/project-infrastructure.md "The modules tier"). Its drive runs
beside the reviews like any every-revision target (or, under `timing: approved`, only
when the round's reviews all approve or every substantial finding awaits the drive:
"Modules timing approved" below), in a fixed order: lint of the revision's changed `.mjs`/`.vue` files, load
of the candidate into the stage instance, restart, readiness, one `selftest` run
per affected module and per core directory (the root with `rootFilter`), the
modules' browser runs when declared, then the finalizers. Which instance that is
depends on the project: one fixed instance its commands name (base-instance mode),
or an instance of the run's own ("A stage instance per run" below).

- **Affected modules** are the triage list (`run.currentWindow.sizing`) ∪ the
  modules of the revision's changed paths; paths outside every module are core.
  Each revision record carries `affectedModules` (`triage`, `fromPaths`, `modules`,
  `unlisted`, `notInTree`, `core`) and `modules: { changed, checksums }`: each
  module's sha256 over its files' path, mode and content hash, from the
  fingerprint's entries; `changed` is checksum inequality against the base's,
  recorded once on `run.modules.base`. Every auditor prompt names the changed and
  tested modules and, when there are any, the unlisted ones; nothing about them
  refuses.
- **One failing module does not hide the others.** Once the instance is up (lint,
  load, restart and ready passed), a test or browser command that exits non-zero
  on its own (`exitedOnItsOwn`, modules-tier.mjs: an exit status of 1–123, no
  timeout, no signal) does not stop the test and browser commands after it
  (`ownFailureContinues`, checks.mjs `runCommandSet`); the drive's result and gate
  are computed from all of them. Anything else stops the rest as in any drive and
  records them in `skipped`: a failed lint, load, restart or ready, a timeout, a
  signal, a command that could not be launched (124–127, 128+n), ssh's own 255,
  or a command reporting the drive unavailable, because the instance's state is
  then in doubt. Every seat's `checks.latest.modules` lists `failed` (every failing
  module or core directory of the drive, with its command and exit), `notRun`
  (outcome unknown, never a pass) and `selftestFailures`, and the gate's reason and
  the run explanation name the same modules (`failedModuleTests`,
  baseline-failures.mjs). The selftest report of a test command that itself failed
  is read for its failed tests' names; it gates nothing the exit did not.
- **One command for every filter.** A test or browser template holding
  `{{filters}}` instead of `{{filter}}` is expanded to one command (`<id>-1`) that
  receives every filter, each shell-quoted as an argument of its own; its plan
  entry carries `filters`, `modules` and `core`, and its timeout is `timeoutSeconds`
  plus `timeoutSecondsPerFilter` for each filter when the template declares that. Its exit does not say which
  module failed: `failed` then names the modules read off the failed tests (the
  `module` a tester states beside a test, else the test name's first segment
  against the module's directory name; `by: test-names`), or one `undetermined`
  entry listing every filter.
- **What failed runs first.** A drive orders its filters so that those whose
  command failed in the run's previous modules drive come first
  (`checkHistory[].modules.failedFilters`; recorded on the check as
  `modules.failedFirst`), modules and core alike, the order otherwise unchanged.
- **Inherited module failures.** A main drive with a named test selector can
  recheck its failed tests on the candidate and then on the saved base. The
  candidate, its rerun and the base must agree on every test name, module and
  thread and diagnostic digest. When a name occurs more than once, every
  observation needs a distinct thread. Each drive must report exactly the
  same threads and outcomes, including passes. Scheduling order can vary.
  Proof version 2 includes the indented
  diagnostic lines under the runner's FAIL heading. A summary with the same
  count and a different list of failing files cannot qualify. The test
  command must produce its own report. The reconstructed base must agree
  with the launch snapshot in every file, including executable modes.
  Each check must complete all required commands and establish the tree
  before and after commands. A stage instance must be dedicated to this run.
  After the named candidate check, the engine destroys that instance and
  requires a fresh one for the base under the same slot policy. It keeps
  all three check directories and both observation records. When the
  instance declares a base identity, each drive must observe the same
  service generation and release before and after commands. A mismatch
  between drives stops the comparison before the next test. If a comparison
  is unavailable before any command runs, the engine can repeat that narrow
  drive once when retries are enabled and the instance is safe to replace.
  It keeps both attempts. It never repeats a memory-pressure wait, a failed
  cleanup or a changed stage. An interrupted comparison records the reason
  in `modules.proof` and stops at `checks-inconclusive`. A drive that failed
  before its test command (load, restart or readiness), or whose test command
  timed out, got a signal or could not start, is such an interruption: it
  observed no test. The stop also applies when every
  substantial finding is `awaitsCheck`. A finding of a reviewer's own still
  goes to the author. Refresh checks can
  verify the candidate again when the stage is healthy. Confirmation
  rechecks the proof against the recorded revision, tree and run base. The raw
  result stays visible. The gate can pass with `modules.inheritedFailures`
  and a matching `modules.proof`. Timeouts, skipped or ambiguous observations,
  missing reports, edits to a failing module's tests or the test launcher,
  changed dependency manifests, an excessive selection and
  other required command failures keep the check blocked. A diagnostic with
  `required: false` may exit with status 1 through 123. A signal, timeout or
  launch failure still invalidates the proof. Subscriber and hook failures
  still block. The ordinary full-tier baseline cache is separate.
- **A targeted failure left to the modules drive.** A test that scans the whole
  tree (`treeWide` in the report) can fail on files the run did not change. Only
  the modules drive compares with the base. The planner therefore permits that
  drive after a failed targeted drive when all of this is true
  (`awaitsModulesDrive`, `checks.latest.awaitsModules`):
  - the targeted drive completed, its report shows every named test and no other
    command failed;
  - each failed test was a tree-wide failure of the run's latest modules drive,
    with the same failure signature;
  - that drive's comparison did not see the test pass on the base
    (`modules.proof.base.passed`);
  - every reviewer approved, or every substantial finding is `awaitsCheck`.

  The revision gets one modules drive, which gates with its own result. Its report
  must show each of these tests as run. A test that is missing, skipped or reused,
  or that lacks a module and thread of the targeted report, makes the check
  `unavailable` and `unproven`. Until the modules drive passes the gate, closure
  counts the failure as owed, also when checks are `optional` and that drive could
  not run. The rule accepts no failure. In every other case the author gets the round.
- **Repeated checks.** Three approved, distinct revisions in consecutive
  repair rounds with the same stable failing tests and diagnostics stop at
  `checks-repeated`. The engine persists the names, revision identifiers and
  check directories on `run.repeatedChecks`. Continue starts a new sequence.
  An incomplete drive, a timeout, another finding or a changed failure breaks
  the sequence. A repeat in another run is advisory and grants no exemption.
- **No automatic full retry after a test failure.** A second drive costs the staging host
  another drive, and the same bytes on the same instance fail the same test. When
  every failed required command of the drive is one of its test or browser
  commands and exited on its own (`failedInTests`, modules-tier.mjs; the same
  `exitedOnItsOwn` that lets the other tests run), the result
  stands at once: `retrySkipped {reason: tests-failed, commands}` on the check, a
  `checks-retry-skipped` event, and the author hears of it in the next round. A
  failed lint, load, restart or ready (or a stage instance's create or start), a timeout, a signal, a launch failure or
  ssh's own exit 255 is not the tests' answer: those keep the retry (`retryFailed`, default 1) as
  for any check. A project's `retryFailed` therefore bounds the infrastructural
  reruns of this tier only.
- **Closure** counts a modules record where the full drive would count
  (`countsForClosure`); the check record carries `modules` (`affected`, `lint`,
  the command → module map `tests`, `failedFirst`, `unusualFilters`, `selftestFailures`).
- **Undeclared.** A project with `infrastructure` but no `testDrive.modules` gets
  each revision's check recorded `unavailable` (`undeclared: true`) with the reason,
  and nothing is driven; under `requirement: required` closure is unmet.
- In base-instance mode a modules drive holds its staging host whole: no other
  drive overlaps it (docs/project-infrastructure.md "How many drives a host runs").
  On a stage instance of the run's own it takes no drive slot. Refresh checks
  of a modules run use the project's modules tier as configured now; a revision's
  `modules` records the `collections` it was read under, and a drive under other
  collections (or a newly declared tier) reads the revision's modules, affected
  modules and the base's checksums again before it runs.
- **Hook expansion.** In a module pool (see "Module locks") whose framework
  declares `modulePool.hookReader` (`runtime/module-hooks.mjs`), each revision is
  read with that command: on each base once, on the revision's rebuild, and,
  when a hook changed, on every other pool member at its committed HEAD with the
  framework's collections, and the other top-level entries that a member links from
  the framework (`frameworkShared`, for example its core and tools), replaced by the candidate's. A command run with its
  working directory at the tree, inside the panel's local check fence (read-only,
  offline), it prints `{declarations: [{module, hook, signature}], subscribers:
  [{module, hook, parameters}]}`: a wrapper around the framework's own declaration
  tooling. A hook whose declaration signature, or any `hooks/` handler's
  parameters, differ from the base is changed, and **every** subscriber of a changed
  hook in the pool is named in `affectedModules.viaHooks` as `{module, project,
  hooks, inTree}` — including one the triage or the changed paths already made
  affected, so the record keeps where each came from. Duplicates go only from the
  combined sets: the run's lock (each module once), the drive's filters (each
  in-tree module tested once) and, per other project, a **subscriber drive**: that
  project's own modules tier on its staging host, on its HEAD with the candidate's
  framework (`runChecks`' `prepared` tree: every framework collection and shared entry of that HEAD is
  removed first, so one the candidate deleted does not survive; `identity.dropped`),
  filtered to its subscribers. Each
  subscriber drive is folded into the revision's modules check (`subscribers` on
  the record): a failed one fails it, one that cannot run (no modules tier on that
  project) leaves it unavailable. A reading that fails — non-zero exit, output not
  in that form, timeout, a fence not proved, or a changed hook while a pool member's
  checkout cannot be read (its subscribers would be unknown) — is `hooks.state: unavailable` with the
  reason and `viaHooks: null` (unknown, never empty), and the revision's modules
  check is `unavailable` and `unproven`: the round is vetoed and closure cannot pass on it. No
  drive starts and no instance is created for that revision. Refresh checks reads
  the revision again before it drives.
  `undeclared` (an empty `viaHooks`, nothing blocked) only when no pool member
  declares a reader; the notice to auditors, the report and the page then say
  the subscribers of other projects were *not read*, never that there are none.

#### Stored selftest results

A framework may keep each module's last passing selftests beside it, in
`<collection>/<module>/testresults.json`, ignored by git, and take them instead of
running the tests again (docs/project-infrastructure.md "Stored selftest results").
The panel names the modules, carries the records and keeps order between runs. Which
record is valid, what identifies a module's content and which module depends on which
are the framework's answers; the panel computes none of them and keeps no results
(`runtime/stored-results.mjs`, `runtime/engine/stored-drive.mjs`).

- **Who takes part.** A run this code started (`run.modules.stored`) whose candidate's
  own test script, the program the configured `{{filters}}` template names, holds
  `--results=`. Every other run keeps its command, gate and scope byte for byte. So does a
  run of a project whose live source *tracks* a `testresults.json`, or where git cannot
  say: the file is that project's source, and none is read, given, removed or written. A
  module whose live directory is a link is not read or written through either.
- **Modules under check** (`moduleScope`, modules-tier.mjs; on the preview, the check and
  the page, each module with its reasons): the affected modules, the direct dependents the
  pool's reader names (`dependencies`) and the hook subscribers. Dependents are tested but
  not locked, and run no browser scenario. When the reader names no dependencies, every
  other module of the tree is `affectedModules.extra`. A missing baseline of the
  framework's own planner starts nothing: the panel never calls it.
- **Preview and drive** read the list through the same function. The run keeps what its
  start was shown (`run.modules.preview.shown`) apart from what the start read
  (`atStart`); each check carries `modules.sincePreview` when revision, deployment,
  options or list differ, the other modules and the subscribers in other projects by name.
  A difference refuses nothing: the drive uses the new list.
- **Every candidate is read before its drive** (`readRevision`): hooks, dependencies,
  contents and the modules to lock. That holds for a revision, for the merge of an
  approved one onto a moved source ("Reconciling a delivery with drifted source"), and for
  a revision re-expressed without a stray result file or found at closure. Each reading
  has a directory of its own, and the base's is kept too (`run.hooks.base.file`).
- **The drive** is given the live records of its modules as one
  `module-testresults-set/v1` file through `--results=`, placed beside the candidate on
  the stage, never in it (a local check's fence shows the candidate alone, so there it lies
  inside while the command runs). The file has an unguessable name and is created new, so
  nothing a candidate command left can lead the write elsewhere, and only that file is
  removed. The answer is read strictly (`stored-results/format.mjs`): one that calls a
  record reused which was not supplied, or was supplied for other content, is unreadable.

| Commands | Records given | Valid answer | `null` | Missing, unreadable or mismatched |
|---|---|---|---|---|
| passed | yes | the report decides | plain drive | plain drive |
| passed | no | the report decides | the report decides, nothing is kept | plain drive |
| a test failed | either | to the author, no second drive | same | same |
| other failure | either | the usual retry | same | same |

  A **plain drive** runs the same commands without `--results=`. Its own report
  decides the outcome. The attempt records the reason in `stored.fallback`.
  A valid answer for an unexpected module or different test inputs receives
  `mismatch`. The panel discards those results. After a missing or mismatched
  answer only this run stays in plain mode (`run.modules.plain`). An unreadable
  format disables reuse for every run with that script text until the panel
  restarts. A well-formed `failed` entry counts as a failed test whatever the
  exit code or the rest of the answer says.
- **Every module reused** passes when the report shows tests that ran (the framework's
  tree-wide ones do each time). With none, the drive is `testedNothing` and blocks. So
  does any other passing drive of such a framework whose readable report shows no test
  that ran, whatever modules its answer lists. A drive without stored-results support
  keeps the gate it had.
- **The extra modules** run in a drive of their own after everything that gates has
  passed, on the same instance. A failure there is shown, and blocks only when the same
  named test fails again on the candidate and is seen to *pass* on the run's base
  (`caused`). Failing there too is `failed-before`; skipped, missing, unnamed, timed out
  or unanswered is incomplete coverage, which is neither a block nor a pass. Both proofs
  read the report of their own test command, and only when that command ended by itself:
  a collector shows whatever the instance holds and proves nothing here. A revision that
  changes dependency manifests gets no such drive.
- **Claims.** Two runs never test one module content at once. A drive claims all its
  contents in one step directly before its test command, after its module locks, slot and
  instance, and holds them until the whole drive has ended (browser runs, collectors and
  the instance's removal included) and what failed or was cut short is voided. So no other
  drive, waiting or newly started, can take a record of that content in between. The
  holder waits for no other run meanwhile and a waiter holds no claim, so no cycle can
  close. The waiter is handed the holder's passing records when the holder's drive
  completed, or tests the module itself. The wait ends with the run's stop and is
  excused from the wall clock (`run.contentWait`). If the run stops or the journal write
  fails while recording the end of the wait, the drive releases its claims before returning.
  For named tests in the targeted tier, a diagnostic drive or a proof, the drive claims
  the modules the tester listed for those tests and every module that changed since
  that report. If any test lacks a declared module, the drive claims every module.
  A test name alone cannot establish which module it covers.
- **Voiding.** A failed or interrupted check voids its contents: no record of them is
  given to a drive until a newer pass is recorded. The live file is removed only when the
  identity inside it is that of the failed content, which is known before the tests from
  the reader's `contents` (the base's own, for a proof on the base), else from the answer's
  `failed` entry or from the panel's own last delivery, and only while git calls the file
  untracked. An interrupted drive of named tests removes files only when the modules of
  every name are stated and in its tree. A failure nobody tied to a module withholds every claimed module's record
  and removes no file. A content a dead panel was testing counts as interrupted at the next
  start. If preparation fails before the test command begins, the panel waits for all
  pending writes and removes only that attempt's marks. No result is voided. If a
  module cannot be updated during cleanup, the panel processes the remaining modules
  before reporting the error. A diagnostic drive is no check and voids nothing.
- **Saving passes.** The panel saves fresh passes after the modules drive,
  even when another module failed. It repeats the write at delivery so a module
  changed by the candidate can qualify once its tested bytes reach the source.
  Both writes require the tested module checksum, a Git-ignored result path
  and no later invalidation. When the reader supplies a dependency graph,
  the panel also checks the live source checksum of every reachable dependency
  under the source locks. This includes framework inputs of subscribers in
  other projects. A pending dependency change leaves the live result intact.
  The framework checks its own content identity on reuse. The check reports `modules.saved` and delivery reports `moduleResults`.
  A failed write does not affect the gate. The drive must verify the tree
  after commands. Every test in a new record must have a reported pass and
  the reported threads must agree with the record. The newest test wins for
  identical inputs. A newer result for different bytes cannot prevent saving
  the result of the version now in the live source. A protected HEAD tree receives no writes or removals.
- **Dependency evidence.** With `modules.verifyDependencyClosure` the panel
  also requires a matching digest of every reachable module's input identity
  and outgoing dependency edges. It follows both code and test dependencies,
  visits each module once and sorts the graph before comparison. The stored
  evidence is bound to the exact record under the pool's content state. A
  waiting drive checks the graph on a direct handoff too. An incomplete
  reading, replaced file or missing evidence requires a fresh test. The
  framework still checks the run mode and the required test keys. This option
  controls reuse within the selected drive. Full verification remains
  responsible for effects outside the selected tests and undeclared edges.
- **A seat's own file** is never read and never delivered: `candidateProjection`
  (fingerprint.mjs) leaves it out of revisions, diffs, composed trees and overlap, for
  resumed runs too, and a change set naming one is refused at the last step
  (`stored-result`; integration likewise). Integrity captures still see it.
- **A full verification** is given no records, writes none and takes no claims, so it can
  test a content another run is testing, and its contents under test withhold no record
  from other runs meanwhile. What fails in it or is cut short is voided like any check's
  (`stored-results/cycle.mjs`).
- It is apart from the baseline cache, and a modules check is no proof for a release.

#### Modules timing approved

`infrastructure.testDrive.modules.timing` (`every-revision`, the default also when
absent, or `approved`; on a playbook target it may stand in `modules` or as the
target's `timing`, and two different values are refused) says when the tier
drives. Undeclared, nothing changes: the target, the snapshot and the configHash
are what they were. Under `approved` the drive runs as any `timing: approved`
target does ("Checks run beside the reviews"): only on the revision every occupied
reviewer approved, or whose every substantial finding is `awaitsCheck`, and a
failure returns the author. The launch is decided on the findings the round's reviews
hold at that moment: on the undisturbed path a revision whose reviews hold a substantial
finding of their own is not driven, the last allowed round included; there only a final round with mixed findings (an ordinary blocker and at least one finding that awaits the drive) records `driveNotRun.reason: rejected-round`; a final round with only ordinary blockers starts no drive and records no `driveNotRun`. A drive started because every substantial finding
awaited it approves nothing, and the same-round re-review may still reject the revision;
recovery may drive a rejected revision again ("Recovery" below). The audit prompt's check block says
the drive has not run on the reviewed revision, and names `awaitsCheck` as the way to
ask for it; a re-review that follows the revision's own drive is told it has run, with
its result. Everything else of the tier is the same on
that path: affected modules and `viaHooks`, `failedInTests`, the retry of a failed
lint, load, restart or ready, the run's own stage instance (its first drive creates
it, later ones load and restart it), dependency sync and `testedNothing`. Module
locks are taken with each revision before its review, whether or not it is ever
driven. Lint stays inside the drive: running it beside the reviews would need a
check level of its own (record, gate and closure exclusion), which this does not add.

With `testDrive.modules.targeted`, a repair revision runs the named selftests
from the previous check or an open finding, and named browser scenarios that
the previous check reports as failed, before its audit. The drive prepares
the candidate as usual, then calls the configured exact-name commands with
`{{tests}}` filled. The run records the selected names and requires evidence
that they ran. Approval still requires the affected-module drive. When no
usable names are available, approval timing applies without an early drive.

- **Shapes.** The drive waits for a verdict the gate can read, so resolution
  refuses a strategy that could not give one (modules-tier.mjs
  `approvedModulesShapeErrors`, each refusal naming its rule): R0 `requirement:
  none`; R1 a loop that records revisions without `consensus: true`; R2 a reviewer
  before the recording step; R3 a reviewer guarded by `when`; R4 a confirmation
  inside the recording loop; R5 a reviewer outside the recording loop after it; R6 a
  standalone recording step with a reviewer after it (a single seat, Prompt, is
  served: it is driven at once); R7 an `until` without the term `review.verdict ==
  approved`. An empty reviewer seat breaks no rule. The bundled coding playbooks
  conform.
- **A result counts only for its own recording.** A round reads the drive records
  of its revision's recording instance: the unbroken run of steps carrying that
  fingerprint up to the step its reviews examined (a fingerprint change or a
  delivery-return decision step breaks it). A record counts when its fingerprint
  matches and it names a step of that instance, or names none while that instance
  is the run's current one. So a revision restored after another (A → B → A) and a
  delivery return that kept the approved bytes are driven again, and closure reads
  that drive; an author answering a failed drive with the same bytes stays in one
  instance, so the run stops `checks-failed-unchanged` as before. A drive that
  cannot run (in place) leaves one `not-run` naming the recording step, and the run
  goes on. An accepted check result covers the drive it names (`check.dir`), not an
  earlier recording's drive of the same bytes.
- **`testedNothing`.** A passing drive that held no test command reads
  `testedNothing` even when a finalizer read a (necessarily empty) report, so it can
  never be the drive that closes the run.
- **Recovery.** A restored candidate is driven at the next drive entry as before,
  so recovery may spend one drive on a revision its round rejected; that drive
  approves nothing, and a recorded blocker still keeps its round from passing.

#### A stage instance per run

A modules tier that declares `modules.instance` (docs/project-infrastructure.md "A
stage instance per run") is driven on an instance that belongs to the run
(`runtime/instance-drive.mjs`, `runtime/stage-instances.mjs`). The contract:

- **Name.** Derived from the run id and nothing else (`instanceName`), valid for the
  stage's tooling, the same in every process of the run. A subscriber drive of another
  project gets a second name from the run id and that project. The engine substitutes
  `{{instance}}` (the root) and `{{instanceName}}` into every command of the tier when
  it expands the drive (`modulesDrive`), so the resolved snapshot holds templates and
  no run's configuration names an instance.
- **First drive, later drives.** The check runner takes the instance before any
  command (`holdInstance`). When this process does not hold it, the drive is a first
  drive: `instance-create` (in the candidate directory), lint, `instance-start`, ready,
  tests. Otherwise it is lint, load, restart, ready, tests on the instance that runs.
  This holds for every drive of the run alike: a revision's check, its retry, a
  diagnostic drive, a reconciled candidate's revalidation.
- **Doubt destroys.** After the drive, `instanceVerdict` reads its command records:
  create, start and ready (first drive) or load, restart and ready (later) all passed
  means the instance stays; none of them run means it is as it was; anything else
  (failed, timed out, cancelled, skipped behind a failure) means what runs there is
  unknown, and the instance is destroyed before the drive's result is returned. A
  retry (`retryFailed`) therefore starts from a new instance.
- **Create refused for a dependency change.** An exit listed in
  `create.unavailableExitCodes` says the candidate's dependency manifests are not the
  stage's. Without `instance.syncDependencies`, or when the revision itself changed no
  manifest (`changedManifests` over the fingerprint's entries: `package.json`,
  `package-lock.json`, `npm.sh`, `dnf.sh`, `node-version` by file name, or the declared
  `manifests`), the check is `unavailable` with the declared reason and the command's
  own words; with the declaration it also says that the stage moved ahead of the run's
  base, and that the run is to start again from the current base. When another run's
  sync stands on the host, a refused `create` first waits while a live process answers
  for it (`foreign-dependency-sync`, excused from the wall clock; the drive that synced
  reverts it as it ends) and asks again, as it does when the host journal shows such a
  sync or revert since the drive began; a sync nobody answers for any more makes the
  check `unavailable` and environmental (`environmental: {cause: 'dependency-sync', by}`,
  `stageInstance.foreignSync`), naming the run, its manifests and its state. The
  candidate is tested nowhere else. No author round; closure under `required` is unmet
  and names the reason.
- **Dependency sync.** When the revision did change a manifest, the check runner runs
  `syncDependencies` in the candidate directory (`instance-sync-deps`; `{{changed}}` is
  those paths, each one shell word; the owner is the instance name), then `create`
  again (`runtime/dependency-sync.mjs`). The stage installs the manifests on its base
  instance, which every instance shares: no install inside an instance, no other tier.
  The sync's own `unavailableExitCodes` (not this candidate's change, a change that
  needs a release, another owner's sync in force) end the check `unavailable` with the
  stage's words; any other failure is a failed check and the author's round, with no
  second drive when the stage itself reported the install failed
  (`checks-retry-skipped`, `dependency-sync-failed`): a retry would stop and restart
  the base instance again for the same answer. The
  refused first create is not among the drive's commands; what it said is
  `dependencySync.createSaid`. The whole sync step is told as a wait
  (`checks-waiting`, reason `dependency-sync`) and excused from the wall clock like a
  wait for a slot: the stage's guard waits for deployments and for commands inside
  other instances before it installs, and one command does not let the engine tell
  that wait from the install.
- **A later revision's manifests.** An instance is created against one state of the
  revision's changed manifests (`manifestsKey`, kept on its slot record). A later drive
  whose revision has another state is not loaded into it: the instance is destroyed
  (`dependencies-changed`, `stageInstance.replaced`) and the drive is a first drive, so
  `create` and the sync decide. Only with `syncDependencies` declared.
- **The sync ends with its drive.** A record per owner (`sync-<owner>.json` beside
  the instance slots, written before the sync command runs, `runtime/sync-records.mjs`)
  says which run installed which manifests (`files`, the stage's deviation from its
  deployed set), its `state` (`syncing | installed | revert-failed`), the instances on
  the host it stopped and how to revert it. The drive that synced destroys its own
  instance and runs `syncDependencies.revert` as it ends, whatever its outcome
  (`dependency-revert`, excused from the wall clock; `dependencySync.reverted`), so the
  stage is back on its deployed set before another run creates an instance. A sync still
  standing afterwards (its revert failed, or its drive was cut short) is read off the
  run (`syncDisposition`): only a run still driving keeps it; every end and a pause,
  delivered or not, and the run's deletion run the revert where the supervisor
  destroys the instance. At the panel's start a record whose lock no live or unknown
  owner holds is judged the same way, and a run whose status is still live counts as
  ended only when its run lock's owner is proved dead. A revert that fails keeps the
  record (`revert-failed`, `revertFailed`) for the next attempt. `run.dependencySyncs[]`
  holds each sync (`name`, `host`, `files`, `durationMs`, `outcome` `synced |
  unavailable | failed`, `reason`) and `settled` once it was reverted. The supervisor
  reads the standing records as readiness `stagingSyncs` (`standingSyncs`).
- **Another run's sync.** A sync and a revert stop every instance on the stage. Each is
  a line of the host's journal (`syncs.jsonl` beside the slots), and a drive notes the
  journal's length as it begins. A drive that failed while another run's sync or revert
  happened is `unavailable` and environmental (`result.environmental`, naming the run),
  never `failed`: it is driven once more whatever `retryFailed` says, and that second
  answer stands (a pass is `recoveredFrom: 'environmental'`, not `flaky`). A failed drive
  that nothing disturbed keeps the rule above: an unavailable retry leaves its failure
  standing. A held instance such an event stopped since its last drive began is not
  loaded into: it is destroyed (`stage-dependencies-replaced`, `replaced.by`) and the
  drive is a first drive. The run is told: each case is on `run.stageDisturbances[]`
  (`when`: `before-drive | during-drive | at-create`) with a `stage-instance-disturbed`
  event.
- **The run's id, and a pinned snapshot.** Every instance command the check runner
  runs inside a drive (create, sync, start, the stale path's destroy, the tier's own) is
  a command of that drive and gets `DEVPANEL_RUN_ID` like any other
  (project-infrastructure.md "One application snapshot per run"), so a create made
  again after a destroy, a stale start or a manifest change can build from the same
  pinned content as the run's first. `create` and `syncDependencies` may declare
  `reportsUnavailable`: their `devpanel-unavailable: <reason>` makes the check
  `unavailable` with that reason, and such a create is never read as a refusal for a
  dependency change, so no sync follows it. The destroy at a run's end or pause, the
  revert and gc run outside any drive and get no run id.
- **Stage full, or held.** An exit listed in `start.busyExitCodes` (the stage runs its
  cap of instances, or a deployment or a dependency sync holds it) is asked again
  (`busyRetrySeconds`), and a run that finds every instance slot of its host taken
  waits for one. Both are waits, on `run.driveSlotWaits` like a drive slot's and
  excused from the wall clock under the same rule ("What the wall clock counts").
- **Stale.** An exit listed in `start.staleExitCodes` says the stage's dependencies
  were replaced after the instance was created. In that drive the engine destroys the
  instance (`instance-destroy`), creates it again from the same candidate (sync
  included) and starts it, once (`stageInstance.recreated`); a second create that is
  refused makes the check `unavailable`. An instance another run's sync stopped after
  it was live is met by the next drive's load or restart, which fails: the instance is
  in doubt, destroyed, and the retry creates one.
- **Destroyed at every end, and at a pause.** The supervisor destroys a run's
  instances wherever it releases an ended run's module locks, and when the run pauses
  (the module locks stay, the instance does not): completed, blocked, failed,
  cancelled, a service shutdown, and again when the run is deleted. A paused run's
  next drive after its resume is a first drive. A dependency sync is settled in the
  same place ("The sync outlives the instance" above).
- **Liveness is the slot's lock.** A slot's lock is held by the process that drives
  the run (`runtime/lock.mjs` identity). Nobody destroys an instance whose lock a live
  owner holds, or whose owner cannot be proved dead. A dead owner's instance is
  destroyed by the next taker of that lock: at the panel's start (`sweepAtStart`,
  followed by the host's declared `gc`), by a drive looking for a slot, or by the same
  run coming back, which removes its earlier instance before it creates another.
- **Record.** `checkResults[].stageInstance` (and each attempt's) names the instance
  and the time of each lifecycle step, and `dependencySync {files, durationMs, outcome,
  reason}` when create was refused under a declared sync (`outcome: not-changed` when
  nothing was run); `run.stageInstances` holds one entry per
  instance the run ever had, with `destroyed {reason, at, durationMs, passed}`.
  The tier records no selftest history and reads no baseline, so nothing keyed by
  `treeIdentity` or `targetKey` across runs depends on an instance name.

### Plan findings are owed by the implementation

The substantial findings raised while the plan was under review are recorded as
`findings.plan` — the commitments the approved plan carries. The implementation
audit receives them and its `reviewResult` must give each one a disposition in
`priorFindings`: `addressed`, `deferred` (with a reason) or `withdrawn` (with a
reason). A review that omits a disposition is a protocol failure and is repaired.

Exactly one disposition per finding id: a `priorFindings` list that names an id
twice is a protocol failure, because "deferred and addressed" is not a
disposition and whichever entry won would decide closure. A review under repair
for any reason counts for nothing — it contributes no approval and no
outstanding findings until the participant restates it acceptably.

A `deferred` finding keeps its severity, so it is substantial exactly as a fresh
finding would be: it appears in `findings.outstanding` marked `source:
plan-review`, sends the author back, and makes `approved` a contradiction until it
is addressed or withdrawn. An approved plan therefore cannot launder an
implementation that quietly dropped one of the plan's fixes — the first live
maildir run did exactly that when a handoff froze the file the plan's fix lived in.

### A finding against an acceptance criterion is blocking

A finding that shows the artifact contradicts one of the brief's acceptance
criteria names it in `contradicts` (the criterion's id, as triage recorded it in
`acceptanceCriteria`). Such a finding is blocking whatever its severity. The
criteria themselves therefore name outcomes, not chores: the triage and orient
prompts refuse "documentation updated"-style criteria, so a wording slip is an
ordinary finding with its own severity, not a criterion violation. The
auditor's own observations outside the criteria keep their severity and may stay
non-blocking. `criterion` alone cannot carry this: it may cite an acceptance
criterion, a plan commitment or an invariant, and a minor note may cite a
criterion it does not claim is broken.

The engine checks it as it checks a deferred plan finding. A `contradicts` that
names no criterion of the brief (the auditor does not invent criteria), one on a
finding that is not `blocking: true`, or one beside verdict `approved` is a
contract contradiction: bounded protocol repair asks the same auditor to restate.
A restated `changes-needed` with the finding blocking sends the author a round;
an unrepaired contradiction contributes no approval and blocks the run once
repair is exhausted. The rule applies to every `reviewResult`, so a plan audit
that finds the plan contradicting a criterion is held to it too; a run without
triage criteria has none to name.

### Residual risk is recorded, not summarised away

The coordinator's `closureConfirmation` carries `residualRisks`: every plan finding
deferred or partly addressed, every criterion met by a narrower reading than
triage recorded, and anything from the original report the candidate leaves in
place. They are copied onto the run's `closure` record and shown with it.

Work that is complete in code is done. A verification the run cannot reach (a phone, a paid
provider call, a store release, a live look, an operator measurement) is recorded with
`accepted: true`: it stays readable on the closure and keeps no issue open. A fault found in
use is a new issue, and its triage names the earlier one. `accepted: false` is for a known
defect, missing work or evidence against a criterion.

## Verification

Verification is often impossible on the panel's own host. Many projects cannot be
run there, and where they can it is on a remote container over SSH.

### The check runner

Project infrastructure in `projects/<id>.yaml` can supply the staging target for
code-producing playbooks. It is included in the configuration hash and run snapshot
and delivered to every participant. Its requirement can only strengthen the
playbook requirement; its staging target takes precedence. Document-only runs do
not launch test instances. See [Project infrastructure](project-infrastructure.md)
for container roles, diagnostics and test-drive configuration.

Check targets may declare `finallyCommands` for logs and process cleanup. These
are attempted after command failure or cancellation with independent timeouts.
Failed required SSH finalizers retain the remote candidate for investigation and make the
result unavailable, unless a required command had already failed: then the result stays
`failed` (a collector that finds nothing after a failed boot is a consequence, and only
`failed` returns the candidate to the author). Remote services must also have a lifetime limit for cases
where the transport disappears entirely.

When a playbook configures `checks.target`, the engine runs it once per
revision, right after the step that recorded the revision, so the next review
sees `checks.latest` for the content it is reviewing. A check is evidence about
one revision and nothing else:

1. The candidate is **rebuilt** from its base commit and patch into a temporary
   worktree and fingerprinted; the fingerprint must equal the revision, or the
   result is `unavailable` and no command runs.
2. The target's commands run in that rebuilt candidate — `local` in the
   worktree itself, `ssh` on the host after an archive of the verified
   reconstruction is uploaded and its SHA-256 recomputed on arrival (a mismatch
   is `unavailable`: the result would not be bound to the revision).
3. After the commands, the candidate is compared with what was materialised —
   locally by re-fingerprinting, over SSH by a remote listing of content
   hashes, symlink targets and modes — entry identity being content **and**
   mode. A modified path, a deleted path, a mode change, or the reappearance of
   a path the candidate itself deleted makes the result `unavailable`: the
   evidence is not bound to the revision. Files a command adds (build output)
   are tolerated and counted. A remote that cannot be listed afterwards is
   `unavailable` too. Over SSH the candidate lands in a directory that is
   created fresh (unique suffix, `mkdir` without `-p`, so an existing one is
   an error) and is listed **before** any command runs: it must contain
   exactly the candidate, nothing missing and nothing extra, or the check is
   `unavailable` — a stale fixture cannot make a test pass.
4. Each command's exit status, signal, duration and log are kept under
   `runs/<run-id>/checks/<n>/`; the result records them. A required command
   that fails fails the set; an optional one is recorded. After a required
   failure, a later command runs only if it declares `needs` (earlier command
   ids; an empty list means independent; a `join` implies its service) and
   every need passed. Any other command is skipped and listed in
   `result.skipped` with the reason. A timeout terminates the command and fails
   it. Cancellation is `unavailable`. So is a required command declaring
   `reportsUnavailable` that exits non-zero with a line
   `devpanel-unavailable: <reason>`: the reason is in `result.error`, unless
   another required command failed, which leaves the result `failed`. Every
   command of every drive of a run gets the run's id as `DEVPANEL_RUN_ID`
   (project-infrastructure.md "One application snapshot per run").

Absence of a target is still `unavailable` at closure, never a pass, and a
result never rewrites the requirement. Scratch selftests an author or auditor
runs by hand are their evidence, not the run's: only the runner's results feed
`checksSatisfied` and the verification level.

### Diagnostic drives

An author who needs evidence from the check target that only extra code can
produce does not put that code in the candidate. It sets
`authorArtifact.diagnosticDrive` (`{ reason, patch, tier? }`), naming a unified
diff in its scratch directory, outside the worktree. The engine then drives the
configured target once on the current revision plus that patch, and gives the
author the result in another turn of the same step and round (`step.diagnosticOf`)
before any audit. That turn numbers its own attempts and uses no review round; it
is a step of the run's budget. `runtime/diagnostic-drive.mjs`.

On a modules target with `targeted` configured, the request supplies exact
`tests` and/or `scenarios` instead of `tier`. The same named commands run on
the variant. A request missing names is refused before starting staging.

The variant is not a revision:

- The revision is rebuilt and proved as for a check. Only then is the patch applied,
  to that temporary directory alone, and the tree fingerprinted again for the
  arrival and after-command comparisons. The worktree never holds it, so no
  revision, fingerprint, patch or delivery can.
- The record is in `run.diagnosticDrives[]` (`diagnostic: true`, `ofRevision`, `variant`
  with its fingerprint, files and patch hash), with no `revision` key, never in
  `checkResults`, `checkHistory` or `baselineChecks`. No approval, consensus round,
  gate, closure condition or refresh-checks reads it. An audit echoing the variant's
  fingerprint is a protocol failure like any other wrong revision.
- The drive calls the runner directly: no retry, base drive, baseline cache, selftest
  comparison or selftest history, and it neither keeps nor continues an instance. Its
  logs and the frozen `variant.patch` are under `checks/diagnostic-NNN/`. Its time is
  counted in `checksMs`.
- Every later seat's prompt lists these drives as diagnostic and not a check of the
  revision under audit (`diagnostic-drives`).

The turn that asks starts no check, because its revision is not the author's answer
yet. A drive waits for checks in flight and runs inline, so no other drive of the run
overlaps it. It gets the run's `DEVPANEL_RUN_ID`, and so the run's pin.

A run has at most 3 records, refused and interrupted ones included. A request on a
turn that records no revision or outside a review loop, a path that is absolute or
contains `..`, and a request past the limit are contract violations, repaired as usual.
What only the drive can find is a refusal on the record, told to the author in the
same next turn: `no-target`, `in-place` (nothing to rebuild from), `integrity`,
`workspace-moved`, `no-smoke-tier`, `patch-unreadable` (missing, not a regular file,
resolving outside scratch, empty, or over 16 MiB), `patch-does-not-apply` (with git's
message; diagnostic code left in the candidate reads this way) and `no-op`. A `local`
target runs the variant as it runs a check, inside the local check fence.

A request is driven at most once. The record is persisted as `running` before any
command, and one still `running` when `drive()` starts lost its owner: it becomes
`interrupted` / `unavailable` and is not run again, though the author may ask anew
within the limit. A finished record answers on replay. A run whose frozen contract
lacks the field is not offered it.

### Inherited check failures (baseline-known)

A failure the project already had before the change must not cost the change
its closure. A failure the change introduced must still block, even inside a
check that also carries inherited ones. `runtime/baseline-failures.mjs`
decides which is which.

**Baseline capture.** The baseline is the same check target run on the run's
base commit, which is the **source revision** (`run.workspace.baseCommit`).
It runs once per run and target, under `checks/base-<key>/`, with no patch.
With `compareBaseline: true` it runs eagerly beside the first candidate check.
Otherwise it is captured when a candidate check fails (after its retries),
because only then can a failure be inherited. A passing candidate never pays
for it. The kept entry in `run.baselineChecks[]` records `sourceRevision`,
`capturedAt` and `failures`, the fingerprints of every failed required
command:
- `{command, test, message, fingerprint}` per failure block;
- one `{command, test: '(command)', message: 'exit <code>', fingerprint}` per command.

A base that could not be checked is not kept, and the next failed check tries
again. Later revisions and refreshes with the same target reuse the baseline;
with `baselineCache` configured, only while the identity read for that check
equals the one the baseline was taken under (`baselineChecks[].identityKey`):
a staging file or the environment that changed between two revisions of one
run means a fresh base drive (in its own `checks/base-<key>-<identity>/`) or a
cache hit on the new key, and an identity that cannot be read reuses nothing.
A baseline gets an `identityKey` only when that identity is established: a
cache hit, or a base drive whose identity read the same before and after it.
An `unstable` drive, or one whose second read failed, has none and is never
reused; the next check drives the base again. Every base drive and every
adopted cache copy gets a directory no earlier baseline record names and
nothing on disk occupies (`checks/base-<key>-<identity>`, then `-2`, `-3`…), so
the evidence an earlier record or comparison read is never overwritten.
A changed target or another source revision has none, so a stale baseline is
never used: it is captured afresh. A tiered target has one baseline per tier
(each tier is its own target definition).

**Across runs (`baselineCache`).** Before running a base drive the engine looks
in `issues/<project>/.baselines/` (`runtime/baseline-cache.mjs`) for an entry
whose key is exactly: the base commit, the sha256 of the tier target's
definition (the `targetKey` above), the content hash of every
`baselineCache.files` path on the target, and the hash of the
`baselineCache.environment` command's output there (run as the SSH account,
never inside a candidate, with `DEVPANEL_RUN_ID` set; only its output enters the
key). No component is approximated; one that cannot be
computed means no lookup and no store, recorded on `baselineChecks[].cache`. A
hit is copied byte for byte into the run's `checks/base-<key>/`, checked against
the entry's manifest (otherwise it is a miss), and recorded as
`baselineChecks[].reused` `{key, entry, fromRun, capturedAt, storedAt}` and
`baselineComparison.reused`. Because the base commit is equal, its
`sourceRevision` is this run's own and the inherited-failure rules below apply
unchanged. After a missed base drive the identity is read again and the entry is
stored only if both reads agree (`cache.state: stored`, else `unstable`,
`unavailable` or `not-stored`); the first entry under a key wins, and each store
prunes entries older than `maxAgeDays` and beyond `maxEntries`. Working-tree
snapshot commits are content-addressed for this (see "Workspace"): the same
checkout on the same HEAD gives the same base commit.

**What is compared.** For each failed required command, the comparison reads
its complete log. A command's output splits into three parts:
- **Failure blocks.** A failure line (`FAIL`, `FAILED`, `not ok`, `✗`, `✘`,
  `×`) with its test identity (the text up to the first ` — `, ` - ` or `: `)
  and every diagnostic line that belongs to it. Outside TAP, that is each
  following stdout line up to the next result line, `--- stderr ---` or the
  end. In TAP, it is the test point's YAML block, and the identity is the
  **path** of enclosing test names (`suiteA > same`): node:test opens each
  test with `# Subtest: X` at its depth and closes it with its point at that
  depth. Blocks pair only when their full paths are equal. A point whose
  enclosing tests are not all open, or that closes a different name than the
  one opened at its depth, leaves the hierarchy unestablished, and that
  command's comparison is not made.
- **Pass points.** `PASS`, `ok`, `✓` or `✔` lines, by their exact text; in
  TAP, by their path. Nothing attaches to a pass line outside TAP.
- **Unattributed output.** Every other line, in order, including all of stderr.

A block's fingerprint is `sha256(command, test, failure line + diagnostic
lines)`, where `test` is the full path in TAP. The stored entry shows it as
`{command, test: 'suiteA > same', message, fingerprint}`. The test identity
and its complete diagnostics therefore decide together.

**Normalisation.** Lines are compared byte for byte; whitespace, blank lines
and indentation are kept. The only rules are these, each at exactly the
position stated:

| # | Rule | Exact position | Defined by |
|---|---|---|---|
| N0 | `\r\n` becomes `\n` | everywhere | line endings |
| F1-a | cut the `$ <command.run>` header and its blank line, and the final `--- exit … ---` line; a header mismatch means the comparison is not made | first two lines and last line of the `.log` | devpanel runner |
| F1-b | `devpanel-check-(<12hex>-<12hex>\|<24hex>\|<6 alnum>)` becomes `devpanel-check-*` | anywhere | engine-generated directory and unit names |
| F1-c | keep the `--- stderr ---` line; it ends any block, F2 never applies after it, and stderr is unattributed | the runner's separator | devpanel runner |
| F2-a | TAP rules apply only when line 1 of the output is exactly `TAP version 13` or `TAP version 14` | first line | TAP |
| F2-b | the ordinal is removed: `<I>(not ok\|ok) <N>[ - name]` becomes `<I>(not ok\|ok)[ - name]` | only on a test-point line `^((?: {4})*)(not ok\|ok) \d+( - .*)?$` outside any YAML block | TAP test point |
| F2-c | a test point's diagnostic is its YAML block: the opener `<I>  ---` on the line directly after the point, through the first line exactly `<I>  ...`; content is kept byte for byte, and deeper block-scalar lines (`      ...`, `1..3`, `# pass 4`) are data | as stated | TAP YAML block |
| F2-d | remove `<I>  duration_ms: <number>` | only as the first line after the opener, at the block's key depth; nested assertion data such as `actual.duration_ms` is kept | node:test reporter timing |
| F2-e(i) | remove `<I># Subtest: X` | only directly before its own test point `X` at the same indent, or opening its nested stream that closes with that point; program output that looks the same is kept | node:test subtest header |
| F2-e(ii) | remove a nested plan `<I>    1..N` | only directly before its parent's test point at `<I>` | node:test nested plan |
| F2-e(iii) | remove the top-level `1..N` and the trailer `# tests`, `# suites`, `# pass`, `# fail`, `# cancelled`, `# skipped`, `# todo`, `# duration_ms` | only as the last nine lines of stdout, in that order | node:test trailer |

Nothing else is removed or rewritten. Numbers, durations, hex values, paths,
`line:col` and timestamps inside a message or diagnostic are values. A new
format is added to this table and to the module together, and its rules must
name the exact structural position they apply at.

**Same-revision comparison.** A failed required command of the candidate is
**baseline-known** only if all of these hold:
- the base of the same source revision also failed it, and not by timeout or
  signal; the candidate did not time out or get a signal either;
- the exit code is the same on both sides;
- every candidate failure block equals a distinct base block;
- every base pass point is still reported by the candidate;
- the unattributed output is identical, in order.

The candidate may add passes. The check's `baselineComparison.failures` holds
the result:
- **`baseline-known`**: every failed required command qualified. The check
  counts as passed for the review loop, `checks-failed-unchanged`,
  `checksOnlyBlock`, refresh-checks and closure, including the verification
  level. `check.result` stays `failed`, because that is what ran.
- **`new-failures`**: at least one block or command fails only on the
  candidate. `newFailures` names them, beside the `baselineKnown` ones of the
  same check, and the check blocks as before.
- **`not-made`**, with the `reason`: there is no baseline, the base was
  `unavailable`, the baseline is of another source revision, a log does not
  read as the runner wrote it, a TAP test hierarchy could not be established,
  the candidate lost base passes, the unattributed output differs, or a
  required command did not run (`notRun`).

  Its outcome is unknown, and a failure is never silently taken as inherited:
  `not-made` blocks exactly as a failure does.

**Recording.** The kept baseline entry holds the base fingerprints, its source
revision and capture time. Each failed check holds its comparison. Closure
copies the outcome to `run.closure.checks`: `result`, `gating`, `comparison`,
`reason`, `baselineKnown`, `newFailures` and `notRun`. The run explanation
names new failures and states a comparison that could not be made. `result.md`
lists baseline-known failures and proposes them as separate issues; none is
opened automatically.

### Selftest reports: new failures by test identity

A selftest runner can report its failures and still exit 0, so the byte rules
above, which read failed required commands, never see them. A command declares
what its output carries with `report: selftest` (typically on a required
`collect-selftest-report` command; how it runs, `required` and its exit are
unchanged; an older spelling with a site prefix, `<site>-selftest`, is read the
same). Its stdout holds exactly one `== <path>/selftest.report` line,
then a few summary lines grepped from the report, then the report's JSON.

**Reading.** From the command's full `.stdout`, the report is the segment from
that line to the next line starting with `== ` (or the end), and within it the
suffix from the earliest line starting with `{` or `[` that parses as one JSON
value. A test is any object with a string `test`; it failed when it has `error`
or `stack` and is not `skipped`, and a name that failed once is failed. The
**identity is the whole `test` string**: messages, timings, the report's path
and line positions are never compared.

**Comparing.** `baselineComparison.selftest` (`compareSelftestReports`):
- `none`: the report lists no failure; no base is needed.
- `baseline-known`: every failed test also fails in the base's report of the
  same source revision.
- `new-failures`: `newFailures` names the tests that fail only on the
  candidate, beside the `baselineKnown` ones.
- `unstable`: every failure that would have counted is listed in `unstable`
  because recorded drives classify the test as unstable (below); it does not fail
  the check.
- `not-made`, with the `reason`: the candidate lists failures but its report,
  or the base's, cannot be read, or there is no base of this source revision,
  or the base's report holds a suite-level failure (a name ending in a
  parenthesised segment: `worker/(suite)`, `(suite-busy)`,
  `admin/(thread-ready)`) while a candidate failure is absent from it, or the
  base's report command failed or never ran (the base stopped before its
  selftests, e.g. at readiness). Such a base never finished its suites, so it
  cannot call a failure new: it is not evidence of a regression, and both mark
  the comparison `baseUnfinished`. A report that was produced but cannot be
  read does not: a fresh drive would read it the same way.
- `not-applicable`: the command itself failed, so the byte rules judge it.

**An unfinished base is driven again.** When an unfinished base is what makes
the candidate's selftest comparison inconclusive (`baseUnfinished`),
`checkCandidate` drives the base once more, past the baseline cache; a candidate
with nothing to judge against it does not pay for that drive. A cached base
found unfinished (stored before such bases were refused) is discarded from the
cache first, or every later run would hit it again and could not store the
complete one under the same key. The unfinished drive stays in
`run.baselineChecks` as evidence with `unfinished: true`, which no later check
reuses (`unfinishedSuites` decides it); a second unfinished drive is compared
(as `not-made`, `baseUnfinished`) but neither reused nor cached, and the review
loop stops as `checks-inconclusive` (above). One redrive, not more: a base that
stops early twice is a staging-drive problem a person should look at, and
Refresh checks drives again when it is fixed. The redrive is independent of
`retryFailed`, which reruns only the candidate's drive; with tiers, each tier's
target has its own base and its own redrive. The DKIM run of 2026-10-17 was
refused twice because a base whose worker suite had timed out made two
inherited failures look new.

A candidate whose report lists failures captures the base even when the check
passed. `gatingResult` is `failed` on `new-failures` and `not-made`, whatever
ran; it never turns any other failure into a pass, and `check.result` stays
what ran, so no retry is started. The failed gate takes the existing path: the
round does not pass and the author gets another one, before any confirmation,
including under `timing: approved`. Closure copies the comparison to
`run.closure.checks.selftest`, and the run explanation names new selftest
failures.

### Unstable selftests

The comparison above judges one drive. Across revisions and runs, a selftest that
fails on bytes that also pass it, or on revisions that have nothing to do with it,
says nothing about the change in front of it, so recorded drives classify it and
its failure stops gating. Nobody keeps a list (`runtime/selftest-history.mjs`).

**The record.** Each drive of a target with a report, candidate or base, leaves one
line in `issues/<project>/.selftest-history/<runId>.jsonl`: which tests failed and
passed, which failed as new, the tree it tested and what the revision changed.
It sits outside the issue, so packing an issue leaves it readable; a base reused
from the baseline cache keeps the id of the drive it came from and counts once. A
file goes once all its drives are past 30 days, and deleting a run deletes its
file. It starts empty: older runs do not record retried attempts or changed paths.
`npm run selftest-history -- --project <id> [--test <name>]` reads it.

**The routes**, within 14 days:
- `same-bytes`: the test passed and failed on one `treeIdentity` under one
  `targetKey`, the current failure included. `treeIdentity` is the hash of each
  present file's path, mode and content of the tree the drive tested, set by
  `runChecks` for both kinds, so the same tree pairs across a changed base and
  between a candidate and a base. Unlike a revision fingerprint it holds no status
  against a baseline. `targetKey` stays in the key: a pass under one target
  definition and a failure under another may be the definition's doing.
- `unrelated-revisions`: it failed as new on revisions proved not to touch its
  module, in at least 2 issues other than the current one. That exclusion only
  stops a run's own regression classifying itself; it proves nothing about touching.

**Touching a module.** A revision is `touched`, `untouched` or `unknown` for a test;
only `untouched` counts for the second route. It needs an established boundary, the
test's own module and not what that module uses:
- a `module` the report states beside the test (optional; a relative directory
  present in the tree), or
- exactly one directory that holds a manifest (`package.json` or
  `module@<name>.mjs`), is named by the test name's first segment (its own name, or
  the manifest's `<name>`), holds a file declaring the test (the whole name, or its
  last segment of 4 or more characters, as a whole word), and is not test-only (not
  named `test`, `tests`, `spec`, `specs`, `__tests__`, `e2e` or `selftest`, and
  holding a file besides its manifests and declaring files).

A directory merely named like the test and the directory of any declaring file only
widen a module: a change there is `touched`, a change elsewhere proves nothing.
Everything else is `unknown` with a `reason`, as is a tree that could not be read
whole (1 MiB a file, 512 MiB in all) or a revision of over 5000 changed paths.

**Expiry.** In time order, 5 consecutive observed passes end the period and discard
everything before them, passes included, so a new failure has nothing to pair with
and gates, and so does the next. A drive that does not report a test, or skips it,
observes nothing. Evidence also leaves the window.

**What a classified failure does.** It is taken out before any base is read: it does
not gate on a revision that touched its module, on one where that is `unknown`, as a
suite-level entry, or with no base or an unfinished one. A test the base's report
fails too stays `baselineKnown`. Others are in `selftest.unstable`, `ignoredByGate:
true`, each with its `routes`, the `evidence` drives (the latest 6, and
`evidenceTotal`), `passesSinceLastFailure` and `revisionTouch`. A suite-level entry
also has `level: suite` and `notObserved`: the tests the base passed and this report
lacks, since tests under it did not run. It asks for no second drive, sends the
author no round, and no operator is asked to accept it. The rest of the drive is
judged as if it were not there. `run.closure.checks.selftest`, the check summary
(`unstableNote`), the run explanation and `result.md` all name it and say the gate
ignored it, because one can still be a real regression. The closure confirmation is
told it is no reason to call a criterion unmet and to name each `touched`, `unknown`
or suite-level one under `residualRisks`. Such a risk does not stop delivery; like
any other, while unaccepted it stops only a `resolved` disposition.

**The auditors read every such drive.** Each drive that ignored a failure reaches each
auditor who has not read it, before delivery, whatever ran it: a drive beside the
reviews or after approval, a smoke, Refresh checks or a reconcile. A step records the
drive its prompt quoted (`checksSeen`). In a round with no substantial findings, a
seat that has not read a drive reviews the revision again in the same round (a step
with `recheck` and `recheckDrive`, the drive's directory). That adds no author turn
and spends no round, and it happens once per seat and drive, so an earlier re-review
never answers for a later drive and nothing can loop. A listed failure alone is no
ground for `changes-needed`; a finding that cites the revision decides as in any
audit. The re-review replaces the seat's review of that round, so its approval is the
one recorded, and a `changes-needed` leaves that seat with no approval of the revision. In a round with other findings the author answers next, and that audit reads
it in `checks.latest` or `previousDrive.unstableIgnored`. An open check acceptance
waits for this turn and is not refused by it.

A reconcile runs outside the review loop, so its drive reaches the seats that
reviewed the approved revision from inside the reconcile, once the gate is satisfied
and before approvals are carried (`engine.noticeAuditors`, steps with
`reconcileNotice`, which never change the approved revision's approvals). The merged
tree is not on disk, so the prompt names the merged paths and a copy of the patch
under `evidence/reconcile/<n>/`. Each approving, the reconcile goes on. A finding
refuses it as `auditor-finding`, naming the findings; a turn that cannot finish
refuses it as `notice-unfinished` or `notice-failed`. Then nothing is carried or
delivered, no author round follows and the run stands blocked as it was, with Finalize
and Reconcile offered as before; another Reconcile makes a new drive with its own turn.

**Opting out.** `classifyUnstable: false` on `checks` or `infrastructure.testDrive`:
drives are still recorded and the failure gates as above. An unset project's target
and `configHash` do not change. History that cannot be read classifies nothing, so
failures gate (`selftest.stabilityUnavailable`); a line that cannot be written never
fails a check (`selftest.historyError`).

### Tooling policy

`workspace.tooling` says what a participant's runtime may reach beyond the
worktree and the run's scratch directory: `allowLiveCheckout` (default false)
and `allowedRoots`. It is stated in every prompt, recorded on the run, and
enforced below the prompt where the runtime allows: Claude Code receives
`--add-dir` for allowed roots and permission rules denying Read, Edit, Write,
Glob and Grep under the live checkout; Codex runs in its `workspace-write`
sandbox. Neither runtime can fence Bash by path; the adapters report that gap
in their diagnostics rather than claim more than they enforce, and the
recorded policy is what an auditor checks a transcript against. Check
commands themselves run only in the rebuilt candidate.

**Declared commands have no network, in every seat.** A declared tooling
command is given to a seat only through the offline wrapper
(`/run/devpanel/tooling/offline`, harness/README.md), which decides in this
order and runs the command only once one holds: a fresh network namespace; the
runtime's own socket denial, proved for the wrapper's process (Codex's sandbox);
a seccomp filter the wrapper installs on itself that refuses every `socket()`
call, proved the same way (a Claude seat's Bash sandbox, where a command can
make no namespace and IP sockets still open). The last two say `isolation
inherited` and refuse loopback too. When none holds the wrapper exits 125
without running the command, and the seat records it as not run.

**A Node child's output that could not be read.** Under some sandboxes a Node
program that reads a Node child through `execFile` gets exit 0 and no output,
whatever the child printed. The offline wrapper measures this for each declared
command once isolation is decided, and changes nothing about the command: `child
output unobservable` on stderr when a child's output came back empty, `child output
unchecked` when the measurement itself failed, nothing when it was read. Each line
carries that call's nonce, and those seen in a turn's output are on its step as
`step.childOutput` and in `result.md`. That is not a failure of the turn and
nothing gates on it: `run.failures` keeps provider refusals (`refusal`), adapter
failures (`runtime`) and fence failures (`environment`), and `step.fence` a turn's
`namespace: 0`.

With `devpanel-offline: child output unobservable` on a command's stderr, a result
that depends on a Node child's output, such as exit 0 with nothing printed or a test
failing on empty child output like `Unexpected end of JSON input`, is not evidence:
not "the command printed nothing", not a pass, and not by itself a defect of the
candidate. Record it as not observed under `verification.notRun`, quoting the line,
and judge from other evidence such as a check drive. `devpanel-offline: child output
unchecked` means it is not known whether such output can be read here. Through the
wrapper with neither line, empty output with exit 0 means the command printed nothing.

Beside the configured roots, every working seat may read the run's `evidence/`
and `checks/` directories (read-only). Once a check exists, its prompt names
`checks/`: each check's directory holds every command's full `.log` and
`.stdout`, the base drive under `base-*`. A seat that needs a test name, a
timing or a log line the summary does not carry reads and quotes it there,
rather than asking the operator whether a criterion may be accepted without it.

**Policy and outcome are separate fields.** Mixing them lets an unreachable host
quietly rewrite a requirement, which is precisely what must not happen.

*Requirement* is policy, declared by the strategy:

| `checks.requirement` | Meaning |
|---|---|
| `required` | auto-close needs a `passed` result bound to the approved fingerprint |
| `optional` | a result, if there is one, must not be `failed`; absence does not block. A result marked `unproven` blocks: the check owes an answer about this content and could not give it (`requirementMet`) |
| `none` | checks play no part in this strategy |

*Result* is a runtime outcome, recorded per fingerprint in `run.json`:
`passed` · `failed` · `not-run` · `unavailable`.

A playbook may **strengthen** the requirement (`none` → `optional` → `required`),
never weaken it. A project that cannot be verified is not a reason to weaken a
strategy that depends on verification — pick a different strategy.

An `unavailable` result under a `required` requirement **blocks the run**. It never
downgrades the requirement. Preflight catches the degenerate case up front: a
`required` requirement with no target configured can never be satisfied, and fails
before anything runs.

Whatever is sent to a remote target must reproduce the exact fingerprint on
arrival, or the result is rejected as not bound to the revision.

## Evidence versus authority

Closure records a **verification level** — `verified` when a check passed on that
exact fingerprint, `review-only` when none did. That describes the *evidence*.

It does not by itself *authorise* an automatic close. Authority is the resolved
playbook's top-level `autoClose.minimumVerification`, and it defaults to
**`verified`**. It is stated once: the strategy's own default is folded into that
value (recorded as `autoClose.strategyDefault`) and does not travel separately
under `completion`, so nothing can read the strategy default and misreport a
playbook that explicitly chose `review-only`.
Closing on agreement alone requires a playbook to opt in explicitly with
`review-only` plus a written justification — it is never a fallback the engine
chooses when checks turn out to be unavailable.

So a run may satisfy every closure condition and still stop: evidence is
review-only, authority demands verified, the run ends `unresolved` with
`closure-not-authorised`, and a human decides. This applies to playbooks that
explicitly require verified evidence or inherit that default.

A playbook that explicitly allows review-only closure (formerly `standard-change`
and `tight-change`) closes this way. After author/auditor agreement on the current candidate, the coordinator
writes a closing report as the final `confirm` step's response: final changes,
acceptance-criterion evidence, review outcome, checks performed or not run, and
remaining limitations. The coordinator must confirm the criteria are satisfied;
the engine then saves the candidate patch and completes the run as resolved.
Passing checks are not required by these playbooks, and missing checks remain
visible as review-only evidence. Failed checks, rejected criteria, stale approval,
and delivery failures still prevent successful completion.

## Disposition: the issue's state, decided separately

A run completing is the run's outcome. `run.outcome` stays the engine's closure
record (`resolved` = the completion checklist passed, `unresolved` = it did not),
but it is never shown as the run's result. What a closed run achieved is derived
from the record by `runtime/run-result.mjs`, in its playbook's words: `reported`
(an analysis report accepted, with its findings), the triage decision itself,
`delivered` (an approved revision reached the source), `artifact-ready` (a patch
retained, the source not updated), `staged`, `deployed`, or `completed` when
nothing more specific applies. A run that did not reach closure is `incomplete`
and `blockedReason` says why. A run carrying `run.landed` — a person's record,
through `POST …/runs/:runId/landed` or the supervisor's `mark_landed`, that they
landed its work by hand (what was applied, commit hash or checkout path, who,
when, what was changed beyond the patch) — reads `delivered` with `resultReason:
manual-landing` whatever its status, and its explanation says who landed it. The
record is an explicit claim: nothing is inferred from the source repository, and
it never alters `run.outcome`, closure or approvals. Once the run has settled,
the run's engine is loaded holding the run lock, re-reads the run under that
lock (a record loaded before the lock is never written back), and writes the
record through its queue (`engine.recordLanding`), like any other engine write. Records written before this vocabulary read the same
way, because nothing stored changes.

Whether the **issue** is resolved is a separate decision, recorded on
`issue.json` as `disposition` — `resolved`, `partially-resolved`, `split`,
`duplicate`, `declined`, `not-reproducible`, `superseded` or `not-resolved` —
with evidence, who decided (operator or supervisor), when, and the run it rests
on. `related` names other issues (`<id>` in the same project or `<project>/<id>`),
each proven to exist: `split` requires the issues it was split into, `duplicate`
exactly one original, and no disposition may name its own issue. When a run is
named, its unaccepted residual risks are copied as `openRisks`, and
`resolved` is refused while any remain: a run that completed its negotiated
work while leaving the reported exposure in place is `partially-resolved`,
not `resolved`. Omitting the run is not a way around this — the newest run
with a closure is used — and only an operator may override, by stating a
reason that is kept on the disposition. The risks are stated before anyone
asks: a run's `explanation.unacceptedRisks` and the issue's `unacceptedRisks`
(the run a disposition without `runId` rests on) are `{runId, risks: [{id, text,
relatesTo}], choices}`, the same set `resolved` refuses on. `acceptRisks: [{id |
text, reason}]` on the disposition accepts risks in that call, by operator or
supervisor: `id` is derived from the risk's text (closure risks carry none), so
one copied from another run matches nothing, and an entry naming no unaccepted
risk, or lacking a reason, refuses the call. Acceptances are kept as
`acceptedRisks` in `issue.json` (run, text, reason, who, when), the file the
disposition is in, so the one atomic write records both, a refused call leaves
neither, and a later disposition keeps them. An accepted risk leaves `openRisks`,
the listings and follow-ups; `run.json` still holds what the coordinator said,
and the run detail's `closure` reads it as accepted with its `acceptance`.
Archiving without a disposition is
always possible from the panel and is recorded as an override
(`archiveOverride`, with the reason when one was given); the supervisor must
set a disposition first and has no override (accepting a risk with a reason is
not an override: it names each risk). Archive hides; disposition states. Neither is inferred from
`run.outcome`.

Unaccepted residual risks can become **follow-up issues** — one per risk,
named after it, with a report carrying the source issue, run and closing
revision, deduplicated by the risk's index in the closure record
(`closure.followUps`). A follow-up tracks remaining work; the source issue
keeps its own disposition, and the defect it reported is never moved into a
follow-up to justify closing it.

The panel's **What remains** section shows, once a run has ended: each
residual risk as open or accepted with its follow-up link, the verification
level and whether any check ran, whether the delivery is a saved patch (not
integrated) or a document, the base the candidate was cut from, and the
disposition with a control to record one.

## Suggesting a split

Triage's `too-large` verdict is the size signal before any work. After work has
begun, the run explanation says the same thing when the record shows it: `next`
keeps its Resume or Continue wording and adds a suggestion to split the issue,
with the run's open findings as candidate parts. `explanation.splitSuggestion`
(`text`, `parts`, `theme`, `limitRaises`) holds the same words and parts, and the
supervisor's run summary carries that object unchanged. It is a suggestion: it
changes no state and no action. No button splits a run after triage, so it tells
the reader to open the parts as issues and record the `split` disposition.

The rule is `runtime/run-explanation.mjs`, over the run's record and outputs, with
no model or decision provider. All of these must hold:

- The run is `blocked` on `budget-exhausted`, `rounds-exhausted` or a Continue
  stop, with Resume or Continue actually available. It was not landed by hand, and
  no cleanup, reconcile or unknown owner is what it is waiting on.
- A limit was raised by hand: a `resumeHistory` or `continueHistory` entry has a
  limit higher than its `previousLimits` value. The engine raises none itself. The
  extra round a `rounds-exhausted` Resume adds is not a limit, and neither is a
  limit set where none stood.
- At least one finding is open (`outstandingFindings`).
- New findings keep naming the same thing. A finding is new where its slug (the id
  after the seat prefix) first appears in the run. Its names are its `criterion`
  and the file of its `location`, compared without case; a finding citing neither
  counts neither way. A name qualifies when new findings cite it in at least two
  review passes, at least one started after the first raise, and it is cited by at
  least half of the new citing findings since that raise.

## Closure

An issue closes automatically only when **all** of these hold:

1. **Same-revision approval** — the author's completed revision and the auditor's
   approved revision are the same fingerprint.
2. **Checks satisfied** — per the requirement table above, *and* the resulting
   verification level authorised by `autoClose.minimumVerification`.
3. **No outstanding blocking findings.**
4. **Coordinator confirmation** — the acceptance criteria recorded at triage are
   satisfied. Agreement between author and auditor is not sufficient; they can
   agree on something that misses the point of the issue.
5. **Delivery completed** — the agreed delivery action actually happened.

A strategy chooses which of these it requires (`completion.requires`). Two more
exist for strategies without the seats above: **report disposition recorded**
(triage and analysis) and **worker completion** — the latest valid
`singleSeatResult` of the writing seat says `completed: true`. A single seat
that reports the task unfinished, with its blockers, blocks the run as
`task-incomplete` and delivers nothing; nobody else on such a run can say the
work is done.

### The single seat

A single-seat run (Prompt) has no review loop to send a failure back through,
so the engine returns the work to the seat itself (`engine.workerReturn`,
`returnToWorker`), at most twice per run (`MAX_WORKER_RETURNS`,
`run.workerReturns`). Two things are returned, decided at closure with every
check settled:

- the check of the current revision **failed at the gate**: the seat gets the
  gate's reason, each failed command's exit and the end of its output, the named
  failed tests and the directory of the logs;
- the seat reported `completed: false` and none of its blockers needs a person
  (`operator-decision`, `missing-information`, `out-of-scope`), while a check of
  this revision has a result: a seat cannot start the drive, so "not verified
  here" is answered by the drive the engine ran after it.

The return is one automatic decision step with key `<phase>:return` (actor
`engine`), which replay reads as one more round of that single step; its text
reaches the seat through the step's `decisions` context, beside `checks.latest`.
A changed candidate is fingerprinted and checked as any revision, and closure is
evaluated again. It is not returned, and the run blocks as before with the
reason on `closure.workerNotReturned`, when a blocker needs a person, the check
did not complete or could not be judged (inconclusive, above), another closure
condition is unmet, the seat answered the last return with the same candidate
(`unchanged`), or the bound is reached (`bound-reached`). An in-place run is
never returned. Operator steps spend no step budget, so three seat turns fit the
strategy's `maxSteps`.

Delivery is explicit, because these are different completion points:

| Action | Completion point |
|---|---|
| `none` | candidate exists under `artifacts/`; nothing leaves the run |
| `worktree-diff` | a patch is produced against the base commit |
| `apply-to-source` | the verified patch is applied to the bound development checkout and its destination fingerprint reproduces the approved revision; the source index and HEAD are unchanged. The same verified commit as `commit` is written first, on `devpanel/<issue>/<run>` in the repository that owns the worktree, so what was applied is always also a commit that can be diffed, reverted or merged, even when the checkout was cut from a dirty working tree (the base snapshot commit is its parent) |
| `commit` | a verified commit on `devpanel/<issue>/<run>` in the repository that owns the worktree, parented on the base commit, built from a throwaway index; the patch is written too. A playbook may strengthen `worktree-diff` to `commit`, never weaken |
| `merge` | reserved; integration is the operator-approved step below |

Implementation, Plan and implement, and Prompt default to `apply-to-source`.
An operator may select `worktree-diff` in the start dialog, via
`runOptions.delivery`, or in playbook YAML. Patch-only completion is displayed as
“Patch ready — source not updated”; it remains a legitimate delivery contract.
Starting with `apply-to-source` deliberately authorizes the engine to write the
development checkout shown in preview/readiness. This includes supervisor starts:
`start_run` has this bounded indirect write capability, while the supervisor and
agents gain no direct checkout command capability. Commit and deployment remain
separate operations.

Source delivery saves and reconstructs the patch before writing. It takes a
destination-repository lock using `runtime/lock.mjs`, checks the bound path and
repository, records current Git state, and compares source with the captured
base. Pre-existing dirty work represented by that base is allowed. Drift on
other paths (someone else's edit, a regenerated file) does not block: the patch is
applied beside it, the patch's paths must then hold exactly the reviewed bytes
and every drifted path must be as it was found, and the application records
`composed: {paths}` because that combination was never tested. The same holds
when the patch changes files under materialized links and is dispatched to
their Git owners (`runtime/owner-delivery.mjs`).

**Merging with manual edits.** Drift on a path the patch itself changes (a
manual edit in the checkout since the run's snapshot) is merged three-way
(`runtime/source-merge.mjs`), on owner-routed paths exactly as on the
checkout's own: base = the file in the run's captured base commit
(`workspace.baseCommit`), ours = the source checkout's file now, theirs = the
candidate's file. Each side must hash as it was read. A text file is merged with
`git merge-file`; changes that overlap, or touch adjacent lines, are a
conflict, and the same change made on both sides is not. Binary files (a NUL
byte in the first 8000 bytes), mode changes, symlinks, a file deleted on one
side only and a file added on both sides never merge: they conflict unless both
sides are identical, and an identical path counts as merged with nothing to
write. Delivery is all or nothing: one conflict means nothing at all is written,
no conflict markers either, and the run blocks `source-delivery-blocked` with
the patch kept for manual application, reconcile or carry-forward as before.
Without a conflict the rest of the patch is applied with `git apply` (the merged
paths excluded) and each merged file is then written in place, under the same
repository lock; the journal records the merge's expected hashes before the
write, so an interrupted merge is recognised on finalize.

The delivery records `delivery.merged: [{path, hunks}]` (hunks: the candidate's
changes merged into the file; `identical: true` when nothing had to be written,
`applied: false` for clean paths of a delivery a conflict refused) and
`delivery.conflicts: [{path, kind, lines}]`. `kind` is `text`, `binary`,
`mode`, `symlink`, `added` or `deleted`; `lines` is `[{start, end, side}]`,
1-based and inclusive: for a text conflict the conflicting regions in the
source file's lines, for the other kinds the whole file, counted in the source
file (`side: source`) or, when the source no longer has the file, in the
candidate's (`side: candidate`); an empty file is `{0, 0}`; a symlink's target
is line 1. Only the conflicting paths go to `application.drifted`, so
reconcile and the automatic changelog reconcile see exactly what conflicted.
After a merge the destination is re-fingerprinted under the lock and recorded
as `delivery.mergedFrom` (the merged tree; `delivery.revision` stays the
approved revision). There is no per-module check tier, so no check runs on the
merged bytes: `delivery.mergeCheck: {ran: false, reason}` says so, and so do the
run explanation and `result.md`, which name the merged paths and every conflict
with its lines. The run blocks only when `conflicts` is non-empty.

A run blocked with an approved, undelivered candidate is carried forward:
`runtime/carry-forward.mjs` applies its retained patch to the next run's fresh
worktree of the same issue after the baseline is recorded (cleanly, else a
three-way merge through the source repository's objects with a throwaway index,
leaving conflict markers), records `workspace.seed`, and every turn of that run
is told what it continues and that defects the earlier reviewers saw fixed must
stay fixed. The carried patch goes through review, checks and delivery again.
Destination selection uses Git's ignore rules and the same HEAD-seeded private
index and exclusion pathspecs as the working-tree snapshot. Ignored checkout
content is neither read nor hashed. Recorded baseline paths and paths explicitly
included in the verified patch remain in the comparison, even if ignored.
`git apply --check` precedes `git apply`; no source index or history is changed.
The destination fingerprint, not command success, gates `deliveryCompleted`.
Changed paths under materialized symlink roots are dispatched to their bound Git
owner checkouts. Launch captures each link target, resolved path and repository;
legacy runs capture these bindings on first delivery. The engine locks all affected
repositories in sorted order, reconstructs the approved artifact, and creates
remapped patches under `artifacts/owners/`. Every pending owner patch passes
`git apply --check` before any checkout is written. Symlinks, owner indexes and
history are preserved. Unowned targets, ambiguous aliases and changed bindings
refuse delivery. Unchanged materialized roots still participate in composition
verification.

`source-application.json` records application intent before the write and verified
completion afterwards. Finalize reads the destination: the approved fingerprint
means done; the unchanged base means not applied and permits application; anything
else requires recovery. Repository identity changes refuse delivery; Git state
must remain unchanged during the application itself. There
is no blind rollback. Owner delivery records destination mappings, patch hashes
and per-repository progress. After interruption, each owner must match either its
captured base or its approved result; finalize applies only pending owners and
verifies the complete application composition. A failed or interrupted
application retains the patch and worktree. Edits that do not overlap the patch's
own lines are merged at delivery (above); for a conflict the operator path is
**reconcile** (below), else **apply manually or rerun** against current source;
Finalize never rebases the candidate or carries approval onto a different
composition.
For an operator-chosen rollback, first run `git apply -R --check <patch>` in
the destination and reverse only when that check succeeds and the affected
paths still match. Otherwise inspect the conflicting edits; never force a
reverse patch over newer work.

Old snapshots retain their delivery policy. An explicit operator request to
`POST …/runs/:runId/apply-artifact` with `expectedRevision` can apply a completed,
approved retained patch, reconstructing a removed worktree from its base. It uses
the same source primitive and records `artifactApplication` separately; it does
not rewrite historical delivery or the snapshot. Missing base or proof refuses
application. `GET …/runs/:runId/patch` downloads the retained patch. A settled
run with an approved revision and no delivery attempt has none, so it serves that
revision's check artifact (`checks/<n>/artifacts/`), labelled as such, and the run's
result step carries it as `changes.patch`. It is served only when base + patch
rebuilds the revision's fingerprint at that moment, so it needs no worktree. It is
for landing by hand: `patch-check` and `apply-artifact` still answer only for a
delivered patch.

**Finalize.** A run that stopped at the hand-off — `delivery-unverifiable`,
`delivery-failed`, `delivery-unavailable`, `candidate-changed-during-delivery`,
`source-delivery-blocked`, or `source-delivery-interrupted` —
still holds the approved candidate in its retained worktree, and nothing about
the reviews has changed. Once the cause is fixed an operator may *finalize* it
(`POST …/runs/:runId/finalize`, the **Finalize run** button, offered as the
`finalize` action). Closure is evaluated again from the disk exactly as the first
time: the fingerprint is re-derived, approvals must still name it, delivery must
still rebuild it. Finalizing can therefore only complete what was already earned,
never bypass a condition; a run that still fails stays blocked with the new
reason, and every attempt is recorded under `run.finalizations`. It takes the
same exclusivity as a start (one live run per issue, ownership through the
lock) and the worktree is settled afterwards by the same disposal rules.

One thing a finalize does beyond completing: when its delivery meets a text
conflict with the source, the conflict goes back to the author exactly as at the
drive loop's own closure ("The engine returns a delivery conflict to the
author"), under the same refusals and the same bound. The run is live again and
the supervisor drives it on like an answered one: the route answers `status:
pending` with `decision.deliveryReturn`, a `run-resumed` event follows, and the
end is announced when the run really ends. The time the run stood blocked is a
stop, not its wall clock, at every finalize, returned or not
(`finalizations[].suspendedMs`, added to `controlSuspendedMs`), and the module
locks its end gave back are owed
(`moduleLocks.owed`): the engine takes them before any turn and waits for a
holder, the finalize is never refused for them. This is how a run left blocked
at a conflict that could not be returned when it closed (a defect since fixed,
an unreadable reconcile policy) gets its author round. The reopened loop gives
that round whichever round replay reads as the approving one: no round recorded
before a Continue or a return ends the loop (a round can read as passing in
hindsight, once Refresh checks passed a revision whose check had failed). An unmet confirmation is
not returned by a finalize; that still blocks. `engine.finalize()` called with
nothing to drive the run on (no `mayReturnDelivery`) returns nothing and says so
in `closure.deliveryNotReturned`.

### Reconciling a delivery with drifted source

When source delivery refuses because edits in the destination conflict with the
approved patch's own paths (`application.state: source-drift`, the conflicting
paths in `application.drifted` and with their lines in `delivery.conflicts`;
older records name them in the message), the run —
blocked `source-delivery-blocked` or `delivery-unverifiable`, worktree retained,
every closure condition met but delivery — offers `reconcile-delivery`
(`POST …/runs/:runId/reconcile-delivery`, the **Reconcile with source** button,
the top-level supervisor's `reconcile_delivery_run`). The name is deliberately
not `reconcile`, which already means integration recovery and runtime session
reconciliation. It takes Finalize's exclusivity and disposal rules, and
`runtime/source-reconcile.mjs` does the work. When every drifted own path is one
the project declares `append`/`prepend`, the panel runs it by itself as soon as
the run ends (`runtime/auto-reconcile.mjs`, actor `engine`), once per run: a run
that already has a reconciliation, a drift on any undeclared path, or a project
that is busy at that moment leaves the run blocked with the button offered.

A run an automatic reconcile applies to is not announced as settled until it is
decided. The engine writes `run.autoReconcile: {state: 'pending', at, owner}` in
the same write as the block, so no reader sees the block without it; `owner`
names the server instance. While it reads pending (`reconcilePending`,
`run-control.mjs`; `reconcilePending` on the issue's run summaries and the run
detail) no `run-finished` is emitted, the top-level supervisor is not woken,
`devpanel.mjs watch --until-settled` keeps waiting, and the explanation says
"automatic reconcile running; do not land by hand". The engine's own `finished`
journal event still fires; readers ask the record. The decision releases them:
an accepted or refused attempt clears the marker in its own write and is announced
as any end. An attempt that never ran (a run it cannot share the project with, finalize refused, the
policy changed, the lock held) is written `{state: 'not-run', reason, at}` under
the issue's lock and then announced. That write re-reads the record, so it leaves
alone a marker someone else decided or re-marked, and it retries on a held lock
rather than trusting the holder to decide: a landing, for one, leaves the marker
as it is. A failed read when a run ends is retried too and never treated as
permission to announce. At startup a marker left by an earlier server is released
as not run, with Reconcile offered, and the attempt is not retried; anything the
startup sweep could not read is read again until it reads, and only then released
if it holds such a marker. Deleting the run and archiving the issue are refused
while it reads pending. These retries have no limit, because a limit would announce
an undecided run: while a record stays unreadable, or a lock owner stays unknown,
the hold stands and the log says so. The issue's `unreadableNewerRuns` lists
records that exist, cannot be read and are newer than `latestRun`, and the watch
does not settle on an older run while one is listed. It re-reads on a timer then,
and after any reading that failed, since no further event may come.

One accepted exception: a newer run record that can never be read again (disk
damage or a hand edit) holds that watch, whether or not a reconcile applied,
because the record alone could say. The watch never claims `settled` for it: it
prints `cannot read run <id>; waiting for it` and keeps waiting until the operator
interrupts it. Waiters are released in every case where the record can be read.

1. The retained patch must still rebuild the approved revision on its base B.
   Paths under materialized links are merged like any other (B holds their
   materialized copies, the destination is read through the links); owner
   delivery records its own-path drift in `application.drifted` too, and the
   merged candidate is dispatched to the owners as any candidate is.
2. The destination is read exactly as delivery reads it (destination
   fingerprint against the run's baseline). B′ is a commit over B with that
   drift written in, built in a throwaway index in the run's recorded Git
   directory (the source repository's objects, or the private fetch of the
   snapshot) and pinned as `refs/devpanel/reconciled/<runId>-<n>`; its
   baseline is the run's with the same entries. Bytes that no longer hash as
   read refuse (`source-moving`).
3. The approved patch is applied `--3way` to a temporary worktree of B′. A
   conflict on a path the project declares `append` or `prepend` in
   `workspace.reconcile` (projects/<id>.yaml only; read when the action runs and
   recorded on the attempt) is resolved by keeping the source's content (stage 2)
   and adding the lines the candidate added there after it (`append`) or before
   it (`prepend`, a newest-first changelog) — only when its change to that path
   is pure addition. Every other conflict refuses (`conflicts`). A value may be
   `{rule, inert: true}`: the same rule, and the path declared inert (step 5); the
   first entry naming a path decides both.
4. Outside the append/prepend paths the merged change must be the reviewed one: a path
   the source did not touch must have the approved bytes and mode, and a
   drifted path must carry the same removed and added lines in the same order
   and the same mode change, positions aside. Anything else refuses
   (`delta-changed`). The merged paths and the appended ones are recorded.
5. The merged candidate is an ordinary revision over B′: fingerprinted against
   B′'s baseline, kept as `reconcile/<n>/` (patch, verified to rebuild it, and
   baseline), and revalidated by the run's configured checks through the same
   check runner and base comparison — a local target always, a staging drive
   only when the requirement is `required` — and judged by closure's rule.
   A failure refuses (`revalidation-failed`). Under the modules tier it is first read like
   any revision, on the merged tree over B′: hook subscribers, dependents, contents. A
   reading that fails leaves its check `unavailable`. It also locks its modules like any
   revision ("Module locks"): the attempt never waits for one while it holds its write
   ticket. It gives the ticket back, waits (202 `waitingFor: modules`, as Finalize does),
   and then merges again, since the source may have moved. Stopped while it waits, the
   attempt is refused (`stopped`) and the modules stay owed.

   The exception is a drift entirely on inert paths. When every path of the whole
   drift (step 2, not only the patch's own paths) is declared inert and every
   other path of the merged tree has the content and mode of the rebuilt approved
   tree (`entry.inert.proved`), and the approved revision has a full result that
   passes the gate, no check runs on the candidate or a base. The result is carried
   to the merged revision (`carriedFrom`, `carriedBecause: inert-drift-only`, its
   `dir` and `at` still the drive's) and is gated against the base it was driven
   on, not B′. The attempt records `noDrive` (why, the paths, the check it kept) and
   `checks: {result: 'not-run', carriedFrom}`; `delivery.reconciliation.noDrive` and
   `closure.checks.carriedFrom` repeat it, and a reconcile that drove has
   `checks.dir` and none of these. Without such a result the checks run as above
   (`inert.notCarried`), and so they do for any non-inert drift (`inert.nonInertDrift`,
   `inert.differing`). A check that depends on an inert file is not re-run: that is
   the project's responsibility (project-infrastructure.md "Reconcile policy: inert
   paths").
6. Accepted: the revision is recorded with `reconciledFrom: <approved>` and
   `baseCommit: B′`, every approval of the approved revision is carried with
   `reconciledFrom`, and closure runs on the rebuilt candidate (a confirmation
   naming the approved revision names it). Delivery is the ordinary
   `apply-to-source` with base B′; `delivery.reconciliation` names the attempt,
   the approved revision, the merge base B, the source base B′, the merged
   paths and the appended ones. In a private repository B′ is also fetched
   into the source repository, and publication translates the merged delta
   (B′ → candidate) onto A′ = the source base A with the same drift outside
   materialized links (`refs/devpanel/reconciled/<runId>-<n>-source`), so
   the snapshot's exclusions and materialized copies never reach a published
   commit; where A was the snapshot itself, B′ is A′. A later Finalize
   rebuilds the same candidate.

Every attempt is journaled in `run.reconciliations` (`reconcile-started`, then
`reconciled` or `reconcile-refused`) and always merges the originally approved
patch. A refusal delivers nothing and leaves the run blocked exactly as it was,
with the conflicting or changed paths listed, or for failed revalidation the
check's whole record on the entry (`checks`, never in `checkResults`, so it
counts for nothing at closure) with `checks.reason` naming the gating condition
that failed; `get_run` and `get_check_log` read it. The next run of the issue
still starts from the approved patch (carry-forward). There is no new verification
level, and integration merges (`integrate.mjs`) are not involved.

## Workspace disposal

A worktree is deleted only when its content is provably captured elsewhere or
provably absent: the comparison against the persisted baseline proves nothing
changed, or a `worktree-diff` delivery completed with reconstruction verified
(or with a provider that offered no reconstruction to check). A `none` delivery
captures nothing, so a completed analysis run whose author touched the worktree
keeps it, with the reason recorded; an unverified patch or an unreadable
comparison keeps it too. "Delivery completed" is never by itself a licence to
delete.

## Integration: approved, bound, into the right repository

Delivery ends at a commit nobody has merged. **Integration** is an operator's
approval (`POST …/runs/<run-id>/integrate` with `expectedRevision`), turned into
a `--no-ff` merge of the candidate's branch into the project's integration
branch, and recorded on the run (`integration`: who approved, the revision, the
repository, the target branch and its head at approval, the merge commit, the
method). An approval names the revision, the target branch and the target head it was
given (`GET …/integration-target` returns the declared repository, branch and
head to approve exactly). It refuses when:

- the project has no complete `projects/<project>.yaml` naming both
  `sourceRepository` and `integrationBranch` (a partial file is invalid, not a
  declaration): without one the only target is a guess, and a guess is how a
  fix lands in the wrong repository;
- the approval names a revision other than the delivered one, a branch other
  than the declared one, or a target head other than the branch's head now —
  the branch moved since the operator looked, and approval was for a merge
  onto what they saw;
- the run's delivery is not a verified commit, or it was already integrated;
- the candidate's repository is not the project's declared **source
  repository** (`projects/<project>.yaml`: `sourceRepository`,
  `integrationBranch`; defaults are the checkout and its current branch). An
  application repository holding a flattened image of modules whose source
  lives elsewhere is exactly this case: committing there is not delivery, and
  the mapping between the two is a project decision the engine does not guess;
- the target branch is checked out in the source repository with tracked
  modifications: merging under a dirty working tree would leave it
  inconsistent. A clean checkout is merged in place so its tree follows; a
  branch not checked out is merged in a temporary worktree.

The merge is **built** in a temporary worktree detached at the approved head,
so its first parent is what was approved whatever the branch does meanwhile,
and then **published** atomically by a compare-and-swap on the **named**
branch ref (`update-ref` with the approved head as the old value) — never
through whatever HEAD points at, so a checkout that switched branches
meanwhile cannot redirect the publication. Every registered worktree that has
the branch checked out is inspected first (a dirty one refuses the operation)
and, after publication, has its index and working tree moved from the approved
head to the merge; a worktree that acquired local changes in between is
reported as stale rather than overwritten, and the publication stands. A
branch that moved in between fails the swap and nothing is recorded as
integrated. Integrations are serialised per repository.

Publication is **phased and persisted**: the record is written with the built
merge and phase `publishing` *before* the ref moves, `published` after it, and
`complete` once every checkout has followed. A process that dies in between
leaves a record that reconciliation settles from the repository alone — at
startup, or on request (`POST …/integration/reconcile`): `publishing` is
resolved by looking at the branch (swapped, or not, in which case it is
`aborted` and integration is offered again); `published` still owes the
checkouts their update. An unfinished publication refuses a second approval.
A stale checkout is not a footnote: the run's `integration.warning` names it
with the reason and a remedy, the panel shows "Published, checkout needs
attention", and the supervisor's run summary carries the same. A
conflict aborts the merge and is recorded as the refusal; nothing is left
half-merged. The supervisor has no integrate action.

## Failure

Round exhaustion, unresolved disagreement, budget exhaustion and protocol blocking
all leave the issue **unresolved**. None of them is a reason to close. A run that
cannot finish is a run that stops and says so.

## Workspace

One git worktree per run, from an explicit base commit chosen by **policy**, never
by whatever HEAD happened to be. `workspace.base` is set by the strategy, may be
overridden by the playbook (`workspace.base`) and by a run (`runOptions.base`),
and the choice, the resulting commit and the checkout's state are recorded on the
run (`workspace.base`):

| `base` | Cut from | Rule |
|---|---|---|
| `head` (default) | the checked-out commit | with `requireCleanBase`, a checkout with tracked modifications is **refused** with the count and the alternatives — a patch against a commit the live tree has left is not a patch against what is deployed |
| `working-tree` | a snapshot commit of the checkout as it is: tracked modifications, untracked files, symlinks; ignored files excluded | built through a throwaway index, parented on HEAD, kept reachable under `refs/devpanel/base/<run-id>`; for projects whose live state is not committed. The commit (and its filtered or materialized successors) carries no run id and HEAD's committer date, so it is a function of content and HEAD: two runs on an unchanged checkout share a base commit, as two `head` runs always did, and run identity stays in the refs named for the run |
| `{ commit: <ref> }` | that ref | explicit |

### What `working-tree` can actually snapshot

A `working-tree` base is built by `git add -A` into a throwaway index, so anything
that reads the tree to decide whether a run may start is answering one question:
what would that command produce, and can it produce anything at all. Two
implementations of that answer drift in one direction — a reader more permissive
than the snapshot approves a tree the launch cannot materialise, and the run dies
after admission and preflight have already spent. So the classification lives once
in `runtime/working-tree.mjs`, and both the launch condition and the snapshot use
it.

| Untracked entry | Fingerprinted as | Because |
|---|---|---|
| nested repository or worktree | `gitlink:<HEAD commit>` | that is what `git add -A` records; hashing the directory's name would miss every change inside it |
| nested repository with no commit | **blocks** | there is no gitlink target to record |
| plain directory git excludes the contents of | its presence and mode | verified with a scoped `ls-files` rather than assumed; if git also lists paths inside it, the entry is not the whole story and it **blocks** |
| symlink | the target text | as the snapshot stores it |
| regular file | content hash | — |
| unreadable regular file (EACCES, EIO) | **blocks** | `git add -A` fails on it |
| fifo, socket, device | **blocks** | git cannot record one, and `readFile` on a fifo does not fail — it blocks forever |
| vanished mid-scan | re-read once, then reported as a moving tree | a tree that moved describes no single state |

Blocking is a refusal, not a note: `inspectLaunchState` returns
`UNREADABLE_WORKTREE` (or `MOVING_WORKTREE`) and admission refuses, so the fault
is found before anything is paid for rather than while the base is being built.

The supervisor uses the complete streamed binary diff and untracked entries
to identify unchanged inputs across launch attempts. The preflight check
reads the checkout again for the base policy, path and lock refusals. It
has no use for a retry key, so it leaves out the diff used only for that key.
A second unstable reading also refuses a direct start before any model probe.

The project may temporarily bind specific directories to their Git trees
with `workspace.codingHeadTrees`. Only coding runs on isolated working-tree
bases use this setting. Each entry names a literal path and the full object
ID of its committed tree. While it matches, the snapshot and destination
comparison use that committed subtree. The launcher refuses an issue whose
sized modules overlap the protected directory before probing any model.
Seats see it as read-only, and delivery rejects a change inside it or a
replacement of an ancestor. The live working copy remains untouched. A
different committed tree expires the entry for new starts and invalidates
the old run's destination comparison. The preview and ready queue report
expired paths so the operator can review remaining local edits. Analysis
and deployment keep their ordinary inputs.

`workspace.excludes` (project or playbook) names pathspec globs a `working-tree`
snapshot leaves out — runtime state, secret directories, symlinked dependency
trees that `.gitignore`'s directory-only rules miss. They are absent from the
base and the worktree, and recorded on `run.workspace.base.excludes`. A pattern may
name a path that `.gitignore` ignores too; it also holds for a tracked file there.

During a single selection pass, links into one worktree share the lookup
of its `info/exclude` and user excludes file. Each link still resolves its
owner, lists its own files and records the applicable `.gitignore` hashes.
Every fresh selection reads the paths and contents again, including the
checks at delivery. Worktrees sharing a Git directory remain separate.

The candidate, the fingerprint baseline and the delivered patch are all relative
to the recorded base commit, so under `working-tree` a patch contains the
author's changes and none of the pre-existing divergence.

**Modes.** A file's mode in the fingerprint is the executable bit only, the
one thing Git carries: delivery rebuilds the candidate from the base commit and
a Git patch, so any other permission bit (a 0600 materialized copy, say) could
never be reconstructed and would block delivery as unverifiable.

**In place.** A run may forgo isolation altogether (`runOptions.isolation:
"in-place"`, the *Work directly in the project checkout* box in the start
dialog, or `workspace.isolation` in a playbook): the workspace *is* the project
checkout, there is no base commit and no snapshot, and there is nothing to hand
off — delivery is recorded as `in-place` with the changed paths, and closure
completes on it. Everything else holds unchanged: the fingerprint is taken over
the checkout against a baseline captured at start, approvals bind to it, turn
integrity quarantines a non-writer's edit or a failed writer's partial work
exactly as in a worktree, and the live checkout is offered to the workers
because it is the work. The panel never removes the checkout, whatever the
retention policy says, and checks — which rebuild base plus patch — are not run.
The trade is explicit and the preview says so: edits land live as they are
made, and a failed or cancelled turn can leave partial edits in the tree.

**Earlier runs.** By default a run's frozen input is human input only: the
report, notes and published findings. Earlier agent turns and result steps are
left out by provenance. `runOptions.accumulate: true` (the *Accumulate results
from previous runs* box in the start dialog, disabled while the issue has no
ended run) is the operator's explicit choice to build on substantial earlier
work — e.g. to implement an analysis's findings. For every ended earlier run of
the issue, oldest first, the window then also freezes
`input/prior-runs/<runId>/`: `steps.md` (every turn in order — investigations,
plans, reviews, handoffs, operator answers — headed with seat, phase, round,
revision and contract, invalid outputs included), and the result step's
`result.md` and `changes.patch` (`runtime/prior-runs.mjs`). A run whose result
step holds no patch (it ended without an approved or delivered revision: rounds
exhausted, a budget, a failure) leaves `candidate.patch` instead: the check
artifact of its last recorded revision, when a check drove that revision. It is
unapproved and not verified against the fingerprint here; the name says so, and
the coordinator is told to have it applied as the starting point, for this
run's own revision, checks and reviews to judge. These come after the
human input under the same input budget, are recorded on `window.accumulated`,
and the coordinator is told they are evidence to continue from, not approval.
The tool-free coordinator sees them as bounded excerpts beside the report and
notes; the seats read the full files. The option is snapshotted with the other
run options; a fresh evidence window keeps the inputs of the first.

**Full verification evidence.** When the issue was opened by a full
verification (`openedBy.from.via: 'full-verification'` with its `cycle`: a red
issue or a flaky-test issue), or is an inquiry whose `inquiry.relatedIssue` is
such an issue, the window also freezes that cycle's evidence under
`cycle-evidence/` (`runtime/cycle-evidence.mjs`): `cycle.json`, the cycle's
record filtered to the exposed projects, and each exposed entry's `checks/`
(selftest report, project log, browser-check report, flaky reruns) from
`issues/.verification/<date>/<cycle id>/<project>/checks/`, or from the
project's run home `issues/<project>/.verification-<date>/runs/<runId>/checks/`
for a stage driven by a Deployment run. The exposed projects are the issue's
own and the members of a pool the record itself names with it under
`outcome.bump` (`withheld[].members`, or `chain`/`notRun` steps of one
framework); every other project's entry and every nested mention of one is
left out of the copy, which says so in its `windowFilter` (projects, how many
entries were left out, the original file and its sha256). No other cycle's
record or directory is read, the evidence directories are computed from the
cycle's layout rather than taken from the record, an evidence directory reached
through a link anywhere below `issues/` is refused (the entry reads `refused`
and nothing of it is copied), and links and special files inside are skipped. It is a copy under the window's evidence directory, which every
seat fence binds read-only; seats never reach `issues/.verification` itself.
Its caps are its own, beside the input budget: `windowLimits.maxCycleEvidenceFiles`
(200), `maxCycleEvidenceBytes` (16 MiB) and `maxCycleEvidenceFileBytes` (1 MiB).
A file over the per-file cap keeps its tail and its entry says `truncated` with
a note; a file beyond the file or total cap is not copied and is listed under
`omitted` with the cap that left it out, and a file or directory that cannot
be read is listed there with its reason while the capture goes on; the capture's
`note` sums these up. A capture that fails as a whole removes what it copied
and reads `unreadable`, so nothing under the window is left unlisted.
`window.cycleEvidence` lists every copied file (`file`, `source`, `sha256`,
`bytes`, `totalBytes`) and the window summary in every prompt names it. When
the cycle's record is gone the window says so (`state: 'pruned'`, with a note
naming the cycle) and holds nothing of it; an unreadable record reads
`unreadable`. A fresh evidence window keeps the first capture.

**Symlinks.** A fingerprint records a symlink by its identity (its target
string, mode `link`), never by what it reaches: following it would fingerprint
content outside the candidate, and a write *through* it would change a live
file while the candidate's fingerprint stayed the same. So a symlink whose
target resolves outside the worktree is decided by `workspace.symlinks`:
`reject` (default) refuses to provision and lists them; `materialize` replaces
each with a copy of its target inside the worktree and re-snapshots that as the
base, so the candidate is self-contained and edits to the copy are candidate
content; `allow` keeps them, records them on the run, and accepts that writes
through them are not captured. Playbook and run may override. The scan for
escaping links traverses everything but `.git`: a link under `node_modules` or
any other path the fingerprint ignores still reaches outside the worktree.

Within a run the author is the sole writer. Two issues of one project may run at once and touch the same
project, which is what the per-run worktree is for. Non-Git projects cannot be
isolated; the default is to block rather than let an author loose on a live tree.

## Locking

Locks carry owner identity — pid, boot id, process start time, host.

Pack, restore and delete of an issue hold its locks for the whole operation, in one
order nobody inverts: the project's admission lock, the id's bundle lock
(`<id>.tar.gz.lock`), then for a folder its run lock (a dead owner taken over, an
unknown one never), its step lock and the moves lock (`server/issue-locks.mjs`). A packed
restore has no folder yet: it takes the run and step locks inside the extracted tree, publishes
it by one rename onto a path that does not exist, and holds the moves lock only for that rename
and the bundle files' removal; its locks then follow the folder until the marker is off and the
kept notes are steps. Step,
note, file and issue.json writes take the step lock; no lock inside an issue folder is
taken with mkdir, so a folder packed, restored away or deleted is never brought back.
A refusal on either side is 409 `ISSUE_BUSY` (retryable) and changes nothing; a writer
whose folder went is 409 `ISSUE_MOVED`.

- **Run lock** — one live run per issue. Several issues of one project may run at
  once. Their candidates may conflict at delivery, which is handled there
  (drift beside the patch is `composed`, on its own paths `source-drift`), and runs
  that may write one file are reported and recorded, never refused (`pathOverlap`,
  `run.startOverlap`; top-level-supervisor.md "Readiness"). Two kinds of run stay
  apart (409, retryable, in this process or, judged by a live lock owner, in
  another; `run-exclusivity.mjs`): a live in-place run holds the checkout, so nothing
  starts, answers or finalizes beside it, and two release-tactic runs of a project,
  because a run's verifiers and its restore come after the release lock is gone.
  Integration approval and its reconciliation (`integrateRun`, `reconcileIntegration`)
  take the issue's run lock fail-fast before reading or writing anything: a lock
  held by a live or unknown owner (or, at the integrate route, a run of the issue
  active here) refuses `RUN_LOCKED` (409, retryable); a dead owner is taken over.
- **Delivery lock** — `devpanel-source-delivery.lock` in a repository's Git common
  directory, taken in sorted order (`runtime/source-lock.mjs`). A delivery holds it
  while writing. A base snapshot that reads the live tree (`working-tree`, or
  materialized links) holds the lock of every repository it reads while reading,
  so it never captures a half-applied delivery: the checkout's, the owners behind
  its links, repositories inside a granted tree, and `nestedRepositories: include`
  ones. Both wait for the other, up to 15 minutes, and a stop ends a snapshot's wait
  (`run.workspace.base.snapshotLock`). A repository the snapshot reads whose lock
  cannot be taken, or a `.git` entry git does not take for one, refuses the snapshot
  (`SNAPSHOT_LOCK_UNAVAILABLE`, before preflight where it can be read then): this
  account needs write access to that Git directory, or the path left out, or a base
  that reads no live tree. One found only while reading refuses `MOVING_WORKTREE`.
  Files in no repository stay unlocked, since a delivery writes only into a repository.
- **Drive slots** — a remote test drive holds one of
  `testDrive.maxConcurrentDrives` slots of its staging host while it runs; over the
  cap it waits and is never failed for waiting (project-infrastructure.md "How many
  drives a host runs"). The wait is on `result.driveSlot` and `run.driveSlotWaits`,
  and with no seat turn running the wall-clock budget does not count it, a wait in
  progress included: an armed deadline looks again when it fires ("What the wall
  clock counts"). Beside a seat turn the time counts. Local checks take no slot.
  A modules drive on a stage instance of its run's own takes none either: its host
  is bounded by instance slots (`testDrive.maxInstances`), each held from the run's
  first drive until the instance is destroyed ("A stage instance per run").
- **Step-allocation lock** — taken by *every* step-creating path, including manual
  creation through the API. Retry-on-`EEXIST` is not sufficient here: two
  concurrent creates with different slugs both succeed and both take the same
  number. This was a live defect once (two steps received `001`); allocation now
  runs under the shared lock with a durable reservation, and a retry after a crash
  resumes the reservation instead of allocating again.

Recovery must establish **positively that the previous owner is no longer active**
— the pid exists *and* its start time and boot id match. Lock age alone is not
evidence: a long invocation is indistinguishable from a dead one by age.

Liveness has three answers (`runtime/lock.mjs`, probes in `runtime/platform.mjs`):
`alive`, `dead` (proven absence, another start time for the pid, another boot) and
`unknown` (no pid, another host, or a probe that failed or answered something
unreadable — a start time with any component out of range is unreadable, never
rolled over into another instant). Only `dead` is taken over — by `acquire` (run,
step-allocation and top-level supervisor locks) and by the supervisor at startup,
which leaves a run whose owner is `unknown` alone, refuses to stop it and labels
it `owner-unknown`. A lock naming the server's own pid is its own only when that
owner is proved `alive`; an `unknown` one is held like any other.
If that process is gone, a person deletes the issue's `.run.lock` and recovers
the run; devpanel never removes a lock it cannot prove dead.

The `unknown` answer for a failed or malformed probe applies to the darwin
probes and to the decision itself. The Linux probes are the code that read
`/proc` before, moved verbatim with their outcomes: a `/proc/<pid>/stat` that
cannot be read, or lacks field 22, still reads as an absent process. On darwin
the boot identity is `sysctl kern.bootsessionuuid` and the start time `ps -o
lstart` in the C locale and UTC, which has **whole-second** precision (Linux:
clock ticks). That is accepted on one argument — XNU allocates pids
sequentially and wraps at 99999, so a pid comes back within the same second
only after the whole range was used in that second — and recorded on every run
as `host.startTimePrecision`. It is unproved until a Mac runs
`cd ~/devpanel/gui && node test/run.mjs lock`.

### Module locks

A framework project and the instances whose `projects/<id>.yaml` names it
(`framework: <id>`, refused when unknown, the project itself, or a project that
names a framework too) form one **module pool** (`runtime/module-pool.mjs`); a
project with a modules tier and no framework is a pool of its own, and one
without a modules declaration has none. The pool's modules are read from the
members' checkouts — `<collection>/<module>/` under each member's
`testDrive.modules.collections` — and each belongs to the member whose real
checkout holds its real directory: a framework collection an instance reaches
through a symlink is the framework's, an instance's own collections are its own.
The module's name is the lock key, so a framework module locked by one instance's
run is locked for the framework's and every other instance's runs.

Runs whose playbook records revisions lock modules (`runtime/module-locks.mjs`):
one lock file per module under `<issues>/.module-locks/<pool>/`, with this
section's owner identity, plus the module, project and issue.

- **At start** `supervisor.start()` reads the pool's locks against the issue's
  triage modules (`issue.json` `sizing.affectedModules`). A module another live run
  holds refuses the start before anything is reserved: 409, retryable, `code:
  MODULE_LOCKED`, the message and `holders` naming module, run and issue. It never
  fails the issue; the supervisor's ready queue shows it waiting
  (docs/top-level-supervisor.md "The ready queue"). Otherwise the set is taken all
  or nothing under the run id the reservation then takes (`run.moduleLocks`,
  `run.modulePool`), and given back if the reservation fails. Disjoint sets start
  side by side; an issue with no sizing takes nothing at start.
- **Growth.** Each revision's affected modules (`affectedModules.modules` and
  `viaHooks`, "The modules tier") not yet held are `revision.moduleLocks.pending`,
  and the drive loop takes them before any review, check or turn
  (`holdRevisionModules`, which every check launch also awaits, so no drive or
  subscriber drive runs on modules the run does not hold); a replay after a crash
  finds them pending and does the same. A module another live run holds is waited for — never while holding part
  of the new set — with `run.moduleLocks.waiting {modules, holders, since}`, a wait
  record beside the locks (rewritten at every poll), a `module-lock-wait` event when
  the wait begins and whenever its modules or holders change (not at every poll), and the time excused from the
  wall clock like a drive-slot wait (`run.moduleLockWaits`). Releasing a module
  locally wakes the runs waiting for its lock file. Every wakeup retries normal
  acquisition and checks the current holder. The five-second poll remains for
  releases in another process and for a missed notification. A stop during the
  wait record write is checked before sleeping. Before each poll the
  run walks the waits-for graph; when it leads back to itself, the **youngest** run
  on the cycle (latest `startedAt`, then run id) gives up every lock it holds
  (`run.moduleLocks.yielded`, told to the next auditor) and waits to take its whole
  set again holding nothing, so no cycle stands; the others keep waiting. Once
  taken, the revision records `moduleLocks.added`.
- **Release** at every run end (`releaseRunLocks`, recorded as
  `run.moduleLocks.released`) and at every pause. A paused run waits for a person and
  does nothing meanwhile, so it holds nothing: when the pause is recorded it gives up
  every lock and owes the set (`yieldForPause`: `run.moduleLocks.owed`, and
  `released` with `reason: paused`), and a start sharing one of those modules goes
  ahead. Its answer or resume is never refused for a lock: the decision is recorded,
  and the drive loop takes the owed set, together with the revision's pending
  modules, before anything else happens, waiting for a holder exactly as growth does
  (`moduleLocks.waiting`, the wait excused from the wall clock; the run's explanation
  says the answer is in and what it waits for). Taken, the set is on
  `run.moduleLocks.retaken` and nothing is owed. What another run changed in those
  modules meanwhile reaches the resumed run at delivery, as drift ("Delivery"). A lock whose owner
  process is proved dead is taken over like a drive slot; one whose owner is
  `unknown` is never taken over; one whose owner is alive but whose run's
  `run.json` no longer reads live is stale and taken over too — unless it is a
  continuation's: a continuation of an ended run first writes a marker
  (`run.moduleLocks.continuation`) on the run record, then takes its locks
  carrying it, and a lock whose marker matches the record's stays held while the
  status still reads ended. The marker goes when the continuation proceeds or gives
  its locks back, so a run that has really ended leaves stale locks; no clock is
  compared.
- **Continuing an ended run waits, never refused.** Resume, Continue playbook, Refresh
  checks, Accept check result and Retry input of an ended (blocked, cancelled…) run, and
  Finalize, are never refused for a module lock: like a paused run's answer, the run
  owes the set its end gave back (`oweEnded`: `released` and any locks an older record
  still names go to `run.moduleLocks.owed`), the decision is recorded (the resume, the
  `<phase>:continue` step, the refresh request, the finalization…), and the engine takes
  the set before anything else happens — the refresh of checks and Finalize's closure
  included — waiting for a holder exactly as growth does (`moduleLocks.waiting`, the
  explanation "Waiting for modules another run is working on", the wait excused from
  the wall clock). A waiting Finalize answers 202 `{status: 'waiting', waitingFor:
  'modules', modules, holders}` and delivers by itself once the set is free; stopped
  while it waits, it stands blocked as before with nothing delivered. A recovery and an
  integrity `restored` or `accept-partial` still take their recorded set again under
  the current process (a restart made the earlier owner dead) before the run goes on: a
  module another run took meanwhile refuses them, naming the holder, the set stays
  required on the record (`run.moduleLocks.released`, `reason: reclaim-refused`), and a
  continuation refused after the set was taken gives the locks back. An `abandon` takes
  none.
  A reconcile of a drifted delivery learns its modules only from the merged candidate, so
  it takes or waits for them, with the owed set, once that is read (`readMerged`); its run
  still reads as ended then, and its locks carry the continuation marker above.
- **Reservations: a recorded decision is not overtaken.** Such a waiter holds nothing
  while it waits (a set is taken all or nothing), so its recorded decision reserves the
  set: `<pool>/reservations/<runId>.json` names the run, its issue, the modules (what it
  owes plus what its latest revision still needs), `since` and the decision. The file is
  written before the decision is recorded, by the process holding the run's issue lock
  (`.run.lock`): inside the project's admission for an answer, after it for Finalize; the
  rule that counts is "file first, decision second". A start reads the pool's
  reservations before it takes anything and again right after its take; a reservation
  standing against a module the reserving run does not itself hold refuses it 409,
  retryable, `MODULE_LOCKED`, the waiter named first (`holders[]` with `reserved: true`,
  `since`, `decision`, `behind`: the runs holding that module now) and what the start had
  taken given back. Whether a reservation stands is read, never written, by everyone
  but its owner: while the issue's run lock names the run and that owner is alive
  (`waiting`) or `unknown` (never dropped, as an unknown owner's lock is never taken over),
  or while the run awaits the next start's automatic continuation after a service
  shutdown (`interrupted`, only with `resumeAfterShutdown` on). A dead owner, a lock
  naming another run, a deleted run or a refused automatic continuation: it does not
  stand. A reservation refuses starts only and makes no live run wait, so it is not part
  of the waits-for graph: wait cycles keep the youngest-yields rule above. Its owner
  removes it when the set is taken, when the wait is stopped (Stop: the module is free
  again), when the run settles otherwise, when the decision is refused, at a delete and
  at an abandon. A service shutdown during the wait keeps it: the run ends `cancelled`
  by `service-shutdown` (a Finalize stands blocked with `finalizeInterrupted`), the next
  start carries the decision on before it serves (`resumeInterrupted`: resume, or
  finalize again) and the reservation keeps its `since`. That replay takes runs newest
  end first, so a waiter may take a module before the run that held it before the
  shutdown; neither is refused and neither can deadlock, since both take their sets all
  or nothing.
- **On disk before it counts.** A lock is written to a temporary file, flushed, linked
  into place and its folder flushed (`persistence.mjs` `writeExclusive`) before the
  taker holds it; a flush that fails leaves no lock. The holder notes, wait records and
  reservations are replaced atomically and flushed the same way, as `run.json` is.
- **Unreadable records** (`runtime/module-locks/unreadable.mjs`). A lock, reservation or
  run record that exists and cannot be read (empty, cut off, not JSON, without the
  fields every such record has, no permission) never reads as "no lock"; only a missing
  file does. A lock's file name is the hash of its module, so a broken one stands for that
  module alone: state `unreadable`, never taken over whatever its age, in the way of every
  run wanting that module, its own included, and of no other. Such a refusal is 409,
  `code: MODULE_LOCK_UNREADABLE`, `resolvableBy: operator`, retryable, nothing started; it
  names the file and the run. The panel never repairs or removes the file: an operator
  restores it, or removes it once sure that no run works on the module.
  - *Whose it is* comes from the holder note written with each lock,
    `<pool>/holders/<module hash>.json` (module, run, project, issue, the lock's token),
    which only the lock's own release removes. Without a note, or with one older than the
    lock, the run records of the pool's projects say who may have held it, as `candidates`
    with a `basis`: `held` (the record holds the module, or released it at its end after
    the lock was written), `possible` (it owes the module, its latest revisions want it, it
    gave it up at a pause or in a refused recovery, or an older note names it) or `earlier`.
    One sure run, or without any a single possible one, is named as the holder, with its `basis`. Messages
    say "possibly" of possible holders, and name at most three runs of a kind and count
    the rest; `holders[].candidates` has them all.
  - *A holder's own `run.json`* that cannot be read does not say its run has ended: the
    lock stands, `unreadable` naming that file.
  - *A reservation* whose run record or run lock cannot be read stands and names that file
    (`unreadable`), also where the other of the two already shows a live or interrupted
    waiter: the refusal is then `MODULE_LOCK_UNREADABLE` too. One that cannot be
    read itself reserves what its run's record says the run still needs; with that record
    gone too it is listed and stands in no start's way.
  - *A waiting run* keeps waiting and gives up nothing for such a lock; its explanation
    names the file. It goes on once the file is repaired and the module free.
  - *A run record of the issue itself* that cannot be read refuses every start on that
    issue with `RUN_RECORD_UNREADABLE` (409, `resolvableBy: operator`), since it may hold an
    unresolved quarantine.
  - A folder of locks that cannot be listed refuses every coding start of the pool with
    `MODULE_LOCK_UNREADABLE`.
  The top-level supervisor's start gate reads the same records before it counts a start or
  reserves a launch (`supervisor.startRecords`); one that breaks between that reading and
  the start is a definite non-start, and the charge is returned.
- **Visible** as `moduleLocks` on readiness and preview (the pool, every lock with
  its state, `reservations` (each standing waiter with its modules, `since`, decision,
  state and `behind`), the issue's expected modules and conflicts, reserved ones first; a
  conflict is a `module-lock` prerequisite of a coding configuration in readiness and an
  information prerequisite in preview, a reserved one worded "reserved by run R …
  waiting since T behind run H"), on the project page
  (`GET /api/projects/:project/module-locks`: the alert names each waiter, since when and
  behind whom) and in the supervisor's ready queue (docs/top-level-supervisor.md "The
  ready queue").

## Retiring refs/devpanel/*

A run writes refs into its source repository (the panel's Git store when the host
keeps one, else the project's repository): `refs/devpanel/base/<run>` (its snapshot),
`reviewed/<run>` and `candidates/<run>` (publication), `reconciled/<run>-<n>[-source]`
and `delivery-return/<run>-<n>[-source]`. They keep objects reachable that a run may
still read: its own checks, finalize, reconcile and delivery return while it can act,
and afterwards carry-forward (an approved, undelivered patch merged onto the next run),
the approved check patch, and `applyRunArtifact` (completed `worktree-diff` and
`commit` deliveries, rebuilt from the recorded base). Nothing removed them; now
`runtime/ref-retention.mjs` does, under one principle: **when in doubt, keep the ref**.
A leaked ref costs a few objects; a wrongly retired one loses evidence.

**What may go.** Only refs of a run in an **open** (unpacked, unarchived) issue — a folder the panel itself takes for an
issue (`issues.js` `isIssueId`) — whose
record is **readable** and **settled** and whose retention is **proven unneeded**, in
one of two ways:

- **delivered and committed:** an exact `apply-to-source` delivery (completed and
  verified; not merged, composed or owner-routed; the delivered revision the closure's;
  no hand landing or later artifact application) whose bytes are committed. The patch
  must be the delivered one (its bytes hash to `delivery.application.patchHash`) and the
  whole delivery (its paths are exactly `delivery.changedPaths`); the destination must
  be the recorded checkout and Git common directory; and the original tree of that
  checkout's HEAD must hold every post-image, mode and full blob id, with nothing at all
  (no file, no directory) at a deleted path. A path changed by a later commit keeps the refs (not proven).
- **the run was deleted:** `deleteRun` reads the gates below before it removes
  anything, from the inventory of every open issue (a run of the same id anywhere else
  keeps the refs) and captures the run's refs with their oids; once the record is gone it
  retires exactly those. A run that fails a gate is deleted all the same and keeps its
  refs (`refs` on the result says why).

**What keeps its refs**, each named in the listing:

| Case | Reason |
|---|---|
| live: running, pending, preflighting, stopping, or a run lock whose owner is alive or unknown | `live` |
| paused | `paused` |
| in recovery: `recovery.required`, an invocation pending or in recovery, Recover offered | `recovery` |
| resumable (Resume offered, a service-shutdown cancel included) | `resumable` |
| finalize-able (Finalize or Reconcile delivery offered) | `finalize-able` |
| reconcile-pending (`autoReconcile` pending) | `reconcile-pending` |
| integration-pending: Integrate offered, `integration.phase` publishing/published, `publication.json` publishing | `integration-pending` |
| a delivery return in flight | `delivery-return-pending` |
| the carry-forward seed (the run the next run of the issue would start from) | `carry-forward-seed` |
| an unreadable record: `run.json` that does not parse, a damaged journal or a recovery finding on record | `unreadable-record` |
| a sibling run in the issue unreadable (the seed cannot be judged) | `issue-has-unreadable-record` |
| an ambiguous record: its `runId`, `issue.project` or `issue.id` not its folder's; a run id in two open issues | `ambiguous-record`, `ambiguous` |
| a packed issue, or a run found in no open issue (deleted run, run home) | `unattributed` |
| an archived, not yet packed folder | `archived-issue` |
| a project folder the panel does not take for an issue (its name not `<YYYY-MM-DD>-…`, the rule `getIssue` uses: a backup, a copy); a run id it holds still counts as a holder | `not-an-issue` |
| any other offered action, or not completed, failed or cancelled | `still-actionable:…`, `blocked`, `not-settled` |
| an active or retained worktree | `worktree-retained` |
| no delivery, `worktree-diff`, `commit`, a hand landing, an artifact application | `not-delivered` |
| a merged, composed or owner-routed delivery | `not-exact-delivery` |
| the patch not the delivered or not the whole one | `patch-unverified` |
| the destination not the recorded checkout and repository | `destination-mismatch` |
| delivered bytes not at HEAD | `not-committed` |
| refs written in another repository than the one scanned | `repository-mismatch` |
| a symbolic ref, or a ref of no known shape | `symbolic`, `other-shape` |
| a repository whose ref format is not `files` (reftable) | `unsupported-ref-format` |

Packed issues are never read, so their refs are never retired; that is a known gap.

**Reading.** Nothing in a listing writes: records are read raw (never through
`store.readRun`, which persists a journal recovery finding), the journal through
`store.inspectJournalReadOnly`, the seed through carry-forward's pure
`selectUndeliveredApproval` over the same strict inventory. Every Git call runs with
`--no-replace-objects` (a replacement tree cannot make an uncommitted tree look
committed) and `GIT_NO_LAZY_FETCH=1` (a partial clone answers a missing object with an
error, so a read never fetches into it), and strictly: a non-zero exit (`git-failed`) or anything on stderr beside
exit 0 (`git-warning`: an ambiguous `HEAD`, a broken ref, the grafts hint) aborts the
pass, as does a directory of the issues tree that cannot be listed (`enumeration`). An
aborted pass reports what failed and never a count of zero.

**Removing.** Per repository, one transaction under its delivery lock
(`runtime/source-lock.mjs`, with the destination repository's): the ref format is read
again (only `files`), the refs listed again (a name no longer direct at its captured oid
stays, `changed`), the proofs made again (the destination's path, repository and HEAD
equal to the listing's, else `destination-mismatch`), then
`git update-ref --no-deref --stdin` with `start`, `delete <ref> <oid>` per ref,
`prepare`. While prepared Git holds every ref's lock; the refs are read once more and
any that moved, vanished or turned symbolic aborts the transaction (`changed`, nothing
deleted); anything the `update-ref` child itself wrote to stderr by then aborts it too, as
`git-warning`; else `commit`. A refusal of an expected oid at `prepare` is `changed` too;
any other Git message is an error. A process killed between `prepare` and `commit`
leaves Git's `.lock` behind and the ref in place.

**Where.** `deleteRun`, and an operator's `npm run --silent retire-refs -- --apply`. The
same command without `--apply` (`gui/tools/retire-refs.mjs`) lists per repository what
would go and what stays and why, takes no lock and writes nothing; `--project <id>`
scopes it; an unknown argument or a `--project` without a name is refused before anything
is read. It exits 1 on an aborted pass or a refused argument. The same scope includes
an existing dedicated run store under `<issues>/.run-stores`, even after its project
leaves `runGitStores`. An alias or a store pointing to another common directory aborts
enumeration. The same recorded-repository and delivery proofs apply to its refs.

## Escaped descendants

Every agent turn runs with `reap`: when it ends, its process group is stopped
and the host is scanned for processes still carrying its `DEVPANEL_REAP_TAG`
(a descendant that left the group with setsid). The tag is created by the
engine and stored on the pending invocation before launch, so a lost owner's
turns can be scanned too. The scan says `complete` (only this proves the
descendants gone), `incomplete`, `unavailable`, or `not-requested` (check
commands, which are not reaped). On a host whose scan mechanism is not proved
(darwin, until a Mac proves `ps -E`; `host.unavailable` names
`descendantScanProof`) the parser's verdict is the status and the record says
`mechanism: 'unproved'`: a listing that parses complete — every row of this user
inspected, this process present, no malformed row — counts as `complete`, its
tagged pids are terminated and the turn proceeds; it is never recorded as plain
proved. A listing that does not parse complete, or a `ps` that fails, is
`incomplete`/`unavailable` with reason `structural`, because no rescan on that
host can prove it.

A turn whose scan is not `complete` records an open cleanup entry on the run
(`run.cleanup.entries`), in the same write as the turn's answer and before the
commit clears the pending invocation that carries the tag, and the run blocks
`cleanup-unproved`: the answer is kept, but no next turn, retry, replacement
model, check or delivery starts, and this wins over a pause or anything else of
the same commit. Concurrent reviews settle first: the run stays live until the
last sibling has, so a lost owner leaves every sibling's tag to owner-loss
recovery. Its workspace is retained. An entry closes in one of two ways:

- **a proof** — the tag is scanned again; survivors of the turn's own reaping
  are terminated and scanned once more, while an owner-lost tag is only
  scanned (survivors are named, never killed). Resume and Recover prove first;
  `POST …/runs/:runId/cleanup-proof` proves on demand. Not offered for a
  `structural` entry or on a host whose scan mechanism is unproved (409
  `SCAN_UNAVAILABLE`).
- **an acknowledgement** — a person's recorded word (`POST
  …/runs/:runId/cleanup-acknowledgement` with a reason; the issue page's
  *Acknowledge cleanup*), kept with who, when, which run and why; refused while
  the run is live. It is an explicit override of the gate, and the only way
  for a `structural` entry (darwin).

An in-place run's workspace is the project checkout, which every issue shares,
so its open entries are also kept in `issues/<project>/.cleanup-barrier.json`:
while one is there no new or resumed in-place run of the project starts (409
`CLEANUP_BARRIER`, which says when only an acknowledgement can lift it).
Abandoning, deleting or archiving the run does not lift it; a proof or an
acknowledgement does, and every lift is appended to the file's history. Once the
issue is deleted or packed by archiving, both work from the barrier entry's own
metadata (issue, run, tag). Worktree runs are not barred. After a lost owner, a tag that scans complete and clean is
proved at once and bars nothing (on darwin as `mechanism: 'unproved'`); a
surviving tagged process, a scan short of complete, or a scan that throws bars
the checkout. The run records are the authority and the file follows them: each
startup reconcile, each proof, acknowledgement and run end puts a run's open
entries on it and lifts the ones it has proved or acknowledged, so a tag written
there ahead of a record a crash then lost does not bar other issues once proved.
A barrier write that fails is recorded on the run (`recovery.cleanupNoteFailed`
at startup) and does not stop the reconcile of the others; the supervisor then
holds those entries itself and admission stays closed (the 409 says the file
could not be written), trying the write again at every in-place admission
until it succeeds. The run record is what survives a restart: the next startup
reconcile reads it and holds the entries again. So nothing removes that record
while an in-place run has an open entry the barrier file does not record (or the
file cannot be read): deleting the run, and archiving, packing or deleting its
issue, are refused (409; `CLEANUP_UNRECORDED` for the run), because a deleted or
packed record is out of reconcile's reach. Once the file holds the entry they go
ahead and the file carries it.
This is one process's guard: an installation runs one panel process, and the
service's exclusive owner lock (top-level-supervisor.md) keeps a second one from
admitting runs.

## Capability: unknown is not unsupported

A roster entry distinguishes the two, because the fix differs:

| | Meaning | Naming an effort |
|---|---|---|
| `efforts: []` | the model supports **no** effort setting — an established fact | hard error, remove it |
| `efforts: null` | **unknown**; nobody has established what it takes | error, verify the entry first |

`verification.status` gates execution rather than loading. An unverified entry
**resolves for preview** — you can inspect a playbook, read its prompts and see its
budgets offline — but a live run refuses it. `haiku-4-5` is verified with
`efforts: []`; `deepseek-flash` has unknown effort levels (`efforts: null`)
despite verified model access.
GPT roster entries list the effort levels verified through fresh and resumed
Codex invocations, with evidence reports referenced in each entry. The Codex
adapter advertises effort support; `defaultEffort: null` retains the runtime
default when no effort is selected. Verification records the CLI setting and
successful completion, not the backend's internal interpretation of that setting.

## Loading versus probing

Separate on purpose:

- **`load.mjs`** — filesystem and schema only, no process ever spawned. Previews
  work offline. Output is one immutable, fully resolved playbook: validated
  participants, effective settings after narrowing, prompt references with hashes,
  budgets, completion policy, and the exact versions and hashes of every
  contributing file. Every failure names its source file and field.
- **`preflight.mjs`** — probes installed harnesses before a live run, with the
  probe injected so it is testable offline.

A probe reports three separate things, because **an installed binary proves only
the first**: `installation`, `authentication`, `modelAccess`. A shallower probe
leaves the deeper ones `unknown` — never assumed `ok`.

Inspect any of this without running anything:

```sh
node server/config/check.mjs                              # resolve every playbook
node server/config/check.mjs implementation --preflight # one, in full, with probes
```

## Start preconditions

Preflight probes at model depth — one paid call per participant — and the
workspace is not cut until after it passes. A source checkout git cannot read
would therefore spend a launch and then fail at provisioning, leaving a run whose
only account of itself was a raw `Command failed: git -C … rev-parse HEAD`.

So the checkout is proven **before anything is reserved or spent**. The shared
`supervisor.start()` path validates it after the project and the playbook resolve
and before `reserveRun()`, so the panel's own start and the top-level supervisor's
`start_run` meet the same gate. Four stable codes, each with the remedy:

| Code | Condition | Remedy |
|---|---|---|
| `UNSAFE_REPOSITORY` | git refuses the checkout as owned by another user (`detected dubious ownership`) | give it to the panel's own user, or record `safe.directory` deliberately |
| `EMPTY_REPOSITORY` | no valid HEAD: the branch is unborn, so there is no base commit to cut from | make the initial commit |
| `NOT_A_REPOSITORY` | the project directory is not a git repository | initialise and commit, or point the project elsewhere |
| `UNREADABLE_REPOSITORY` | anything else git refuses, HEAD included | git's own words are kept as `detail` |

Because the check runs before reservation there is deliberately **no run**, and
therefore no `run.failure` to classify. The classification travels on the rejected
start instead — `class: 'environment'`, `started: false`, `retryable: false`,
`status: 422` — and the API returns those fields beside `error`.

Each fault also says **what could clear it**, in `resolvableBy`. This is capability,
never permission. `commit-action` means an action that commits the checkout would
clear it — `EMPTY_REPOSITORY`, and the launch-state gate's `DIRTY_BASE`.
`operator` means no configured action can: ownership, a missing repository, a
broken HEAD, or a lock or run record that cannot be read ("Module locks", Unreadable
records; those are 409 and retryable).

Capability is not authority, and the gap between them is where the damage would
be. Whether the top-level supervisor may run an action to clear a fault is decided
by two things the server checks before dispatch, never by the model's reading of
its mission: the activation's `projectActions` grant, and what the action
**declares** it does (`effect: commit-checkout`). See
`docs/top-level-supervisor.md`, "Repository faults are work the supervisor can
do". `DIRTY_BASE` is the case to be careful about granting: committing a dirty
checkout commits whatever is in it, which may be the user's own unrelated work,
and a refused start is not authorization to do that.

Run participants do none of it: their worktree's content is the revision's
identity, so committing in it or reaching the live checkout would change what the
fingerprint measures. The top-level
supervisor's start gate reads `started === false` and releases the concurrency
slot rather than holding it as uncertain, and records the unchanged input as a
failed launch, so the same start is not retried blindly. A preflight refused with
no failure, only unproven findings (a probe that timed out or was cancelled), is
not recorded: it says nothing about the inputs, so the same start may pass, and
`maxStartsPerIssue` still bounds the retries. `run.preflight.counts`
(`failures`, `unproven`) carries the distinction; a record without it is guarded.

A start refused for what is occupied right now carries `started: false` and
`retryable: true`: a run active or starting on the issue or project, a held run or
admission lock, the concurrency limit, a stopping server or supervisor, a model on
an availability hold. The identical start can pass once that clears, so the gate
records no guard, releases the reservation and gives the attempt's charge back to
`maxRuns` and `maxStartsPerIssue` (`chargeReturned` on the launch). An archived
issue, a closed inquiry and the repository, base-policy and configuration refusals
are not momentary and stay guarded.

What this gate does **not** judge is cleanliness. A dirty checkout is a legitimate
start under `working-tree`, and refusing it under `head` is the base policy's
decision (`DIRTY_BASE`), taken against the tree as it is when the workspace is
cut, not against a reading taken earlier. A `deployment` run is exempt from the
gate entirely: its workspace is the archive of an already-staged release, so the
state of the source checkout says nothing about whether it can run.

## The launch gate

Preflight returns `launchReady`, true only when nothing failed **and** nothing is
unknown. Positive evidence is required: an unprobed or unproven connection is not
a green light.

Callers must not hand-test the field. Removing the old `ok` field did not make
callers fail closed on its own — `!undefined` is truthy, so anything branching on
a negation would sail straight through. Use the gate:

```js
import { preflight, assertLaunchable } from './config/preflight.mjs'
assertLaunchable(await preflight(resolved, { probe }))   // throws unless === true
```

A probe result is **untrusted input**. Before it is interpreted it must validate
against `harness-capabilities.schema.json` — otherwise a truthy non-boolean such as
`resume: "unknown"` reads as a capability — and its `id` and `connection` must
match the connection that was asked about, so one provider's authentication cannot
vouch for another's.

## Dry-run preview

`previewRun()` renders what a run would do, reading configuration only. It performs
no invocation, no authentication probe, no workspace, no run directory, no lock and
no step allocation — asserted by comparing the issue and project trees byte for
byte before and after.

Values that only exist at runtime render as visible symbolic slots, never as empty
strings: an empty substitution reads as "the template has nothing there", which is
a different and misleading claim. Each slot says where the value will come from —
`«steps.plan.response · produced at runtime by the author in step "plan"»`.

Two things are unpreviewable by nature and are shown as slots rather than guessed:
the prompts the coordinator authors during the run, and every future agent output.

```sh
node server/runtime/preview-cli.mjs <playbook> [--issue <project>/<id>] [--prompts]
```

### Retained work in the start preview

With an issue, the preview also says what a follow-up start would build on
(`retainedWork`, `runtime/retained-work.mjs`). Every file it reads (run records, journals
and their legacy disposition, outputs, snapshots, the reservation list, step responses and
the retained files) is opened `O_NONBLOCK` and checked to be a regular file on the handle
before anything is read (`persistence.mjs readRegularFile`, the store's own reads, and the
dry walk's), so a FIFO or device in a record's place is unreadable, never waited on. The same holds for
the other readings the start preview awaits: the refusal lookup (`refused-seat.mjs`), the path overlap
and modules coverage (earlier runs through `store.readRunReadOnly`, one malformed run a gap, patches read
non-blocking), the module-lock records, the issue's own `issue.json`, run records, last outputs and step
owners (`issues.js`, read with `getIssue(…, { settle: false })`, which leaves a pending repeat lookup for the
issue page to settle), so the preview writes nothing and waits on no special file in those readings. A
residual risk remains: a production preview's release selection (`release-selection.mjs`, unchanged) still
hashes and extracts a staged archive by its path, so a FIFO or device in `release.tar`'s place can stall that
preview. Retained work itself runs no git (the existing overlap reading may list a retained worktree's changed
paths with git, read-only), invokes nothing and writes
nothing — run records are read with `store.readRunReadOnly`, so a damaged journal is
reported, never persisted as a recovery finding — and it decides nothing: provisioning asks the selector again at launch, and
Accumulate captures its window then, so a change in between is followed by the launch.

- **The seed** is the carry-forward selector's own choice (`undeliveredApproval`), and
  whether this start would apply it is the launch's own decision (`seedApplies`: a
  writing seat, no staged production release, not in place). A run whose patch was
  landed by hand (`run.landed`) or applied afterwards (a verified `artifactApplication`)
  is delivered: it seeds nothing, and nothing older is seeded in its place. Its file is
  read as provisioning reads it, opened `O_NONBLOCK` and checked to be a regular file on
  the handle before anything is read (`readSeedPatch`), so a FIFO in its place gives the
  existing context-only outcome at once, at launch and in the preview.
- **Candidates** are each earlier run's patch Accumulate would carry (`changes.patch`, or
  `candidate.patch`). Whether this launch would include one is the capture's own walk
  (`current-window.mjs walkWindowInputs`) run without reading or writing: the same order,
  the human input first, the generated `steps.md` charged its rendered bytes, and one
  resolved budget whose per-file limit is `inputFileLimit(windowLimits)`. An input error
  that would stop capture (an unreadable input, a run record that does not parse) means the
  capture returns no window at all, so no candidate, before or after it, is offered through
  Accumulate (`capture-fails`), and the preview says capture would fail; readable findings
  stay shown. Any error in that prediction (a reservation file that does not parse) stops
  only the prediction. Originals are discovered per run, each on its own and whatever the
  walk listed: the delivered patch, the patch a delivery returned, and the check original of
  the last revision with the resolver's own rules (`retainedArtifactCandidates`: results and
  history, the revision and its `migratedFrom`), a reachable copy of another revision
  hiding none of them, and the seed hiding only its own source (a check original of the
  seed's revision beside a missing delivery seed is linked). A patch a delivery returned is
  offered only as the seed, the download route's own rule (`returnedServable`); otherwise it
  is a diagnostic. Malformed return pointers and reconciliation entries cost only themselves; each access path is judged by its own bytes (an empty copy does
  not hide a non-empty original); outputs are read one file at a time; a run that exists
  but cannot be read (EACCES on its directory, a record that does not parse) is listed as
  unreadable with its code and makes the findings state unknown. Each run is read apart: a
  malformed field (an object where a list belongs) costs that run's part only, never the
  preview. A candidate counts only with a way to reach it: included by this start's Accumulate, included if
  Accumulate were turned on, or a verified download. One with none is a diagnostic, and so
  is a candidate a check of the run's last revision recorded whose original is gone, is not
  a regular file or cannot be read (Accumulate would not list it at all; a reserved result
  folder without `changes.patch` does not hide it). Such an original that a recorded digest
  does prove (a migrated revision, whose file keeps its old fingerprint) is linked. A
  zero-byte patch never counts as reusable.
- **The label** is `seed`, `retained-candidate`, both, or `none`; a seed that cannot be
  read is shown beside any candidate, never instead of it.
- **Links** go to `GET …/runs/:runId/retained-patch?artifact=delivery|returned|check&revision=R`,
  which reads the original once, checks it is a regular file within the upload cap,
  and sends those bytes only when they hash to a digest the runtime recorded from the
  bytes it wrote and verified: `delivery.patchHash`, else an engine apply-to-source
  delivery's `delivery.application.patchHash`; a delivery return's `from.patchHash`;
  a check artifact's `artifact.patchHash`, kept on both `checkResults` and `checkHistory`
  (a delivery return clears the first), every record of the revision walked newest
  first. `run.artifactApplication.patchHash` is never evidence: it is taken from a
  second read of the file after its reconstruction was verified. Without a matching
  digest, over the cap, or with the original gone, the preview says why and offers no
  link; the result step's copy is never served. An artifacts or checks directory that
  resolves outside the run is refused; a path inside it that cannot be resolved for lack of
  permission is reported unreadable. A run from before these digests whose
  delivery recorded none gets no preview link; the run page's `/patch` still serves its
  retained file as before (it rebuilds only an approved check artifact).
- **Findings** are the run's recorded `outstandingFindings`, each tied to its evidence:
  a review finding to the revision the accepted review examined (`acceptedReviews`, the
  engine's own selection), a deferred plan finding to the plan, a closure finding to the
  confirmation step its return names (`closureReturns[].confirmationStep`) and the revision
  that confirmation examined (read from its output, with or without the run's snapshot); a refused reconciliation's findings under its merged revision;
  the last check of the shown revision only. A run that records no findings field, or no
  accepted review, says findings are unknown; with no qualifying run the latest ended run
  is shown, and with no ended run at all the preview says no findings are recorded.
- **Checks** are `checksOutlook`: not run in place, none, unavailable (no target, an
  undeclared modules tier, unreadable coverage; a playbook that records no candidate revision reads not run), or configured with `checkSchedule`,
  each recording phase's default timing and the exceptions the engine applies, and the
  configured command ids of each tier that runs (`commands`: smoke and targeted only when the
  schedule runs them; the full or modules tier with its finalizers), shown by the dialog: beside the
  reviews only when the engine runs checks concurrently (`checks.concurrent`,
  `reviewPolicy.concurrentReviews`), else before the reviews go on; the resolved
  `retryFailed` count and the cases that skip a retry (an earlier revision failed the same
  way; for a modules drive, which compares no earlier revision, only its first drive skips
  the retries, when its tests ran and failed or the stage reported its dependency install
  failed; a failing retry is retried again within the limit, whatever failed); the early drive only while no check of
  the revision has failed (a failed smoke gets its full drive only in the last round); in
  the last round, the same-round re-review when every substantial finding awaits the check.
  The CLI's tier lines name commands only, and smoke continuation is stated as conditional
  (only a smoke that passed on its first drive and was kept for the same revision and target
  is continued; otherwise, and on a refresh or after a failed continued drive, the full drive
  runs from scratch; its order and service-start warnings are said only of a continued
  drive); which tier runs when is each phase's schedule
  (a phase with no occupied reviewer drives the full tier when the revision is recorded).
  The dialog's chip and the preview CLI print timing only when checks will run.
- The preview never says the patch applies cleanly.

## Structured output

The machine-readable part of a response is found by a scanner that understands
JSON strings, not by a regular expression. A non-greedy fence match ended inside
a handoff prompt that contained three backticks and rejected a valid answer as
"no parseable json block"; the scanner finds the object's real end.

Selection is conservative. Objects inside ```` ```json ```` fences are preferred;
bare objects are the fallback. Among the candidates only those that satisfy the
contract are kept. Exactly one survivor is the answer. Several *different*
survivors are **ambiguous** and go to repair — the engine never picks one. Every
rejected output is classified, and the classification travels with the run:

| `classification` | Meaning | Whose problem |
|---|---|---|
| `no-structured-output` | no JSON object anywhere in the response | the agent's |
| `contract-violation` | an object was found; it fails the contract, and the error says how | the agent's |
| `ambiguous-output` | more than one different compliant object | the agent's |

A valid object the engine could not find would be an engine defect; that class no
longer exists by construction, and a run blocked with `protocol-repair-exhausted`
exposes `diagnostics.protocol` — attempt, classification, error, candidate count —
so a reader decides from evidence rather than paying for a retry that changes
nothing.

For `authorArtifact` alone, a complete JSON fence may contain the answer under
one outer key named `authorArtifact`. The engine removes exactly one such layer
when the object has no siblings or duplicate keys at any depth. It checks the
inner answer against the frozen schema and the usual revision and diagnostic
rules. Distinct compliant answers still require repair. The original response
is retained and `diagnostics.unwrapped` identifies the zero-based candidate
indices. Stored decisions keep the interpretation recorded at the time.

### A repair says what was wrong

A repair turn restates the contract **definition** — required fields, enums and
descriptions rendered from the snapshotted schema — and quotes the validator's
error for the previous attempt. "Could not be read" told the first live authors
nothing they could write to.

A single `handoff` candidate can exceed the frozen prompt limit by up to 5%
on any attempt. Length in Unicode code points must be the only violation.
The output carries `tolerated`
(`limit`, `length`, `lengths`), the prompt is delivered whole, and the participant
is still told the stated limit. Everything else, a `triageResult`'s `firstHandoff`
included, is repaired and exhausted as before. The decision is made when the turn
is committed and recorded, so replay repeats it and a run already blocked is not
re-judged; its Resume grants a further attempt, which is judged this way.

## Every named context item is delivered

A step's `context` list is a promise that the participant has those things in
front of it. The engine keeps that promise itself: for a coordinator-authored
prompt it appends **every** listed item, verbatim, under `## Context supplied by
the engine`; for a strategy template it appends whatever the template did not
already render. A brief that summarises the plan, or names a path the recipient
cannot reach, no longer decides what the recipient sees. The contract definition
for the step's output is appended the same way.

The snapshot embeds the output contracts (`contracts.defs`, with the schema hash)
alongside the prompt bytes, so the definition a turn is shown and the definition
it is judged against are the same frozen text. Validation is **compiled from the
snapshot**, keyed by that hash; the schema files on disk are not consulted once a
run has started, so editing one cannot flip a recorded answer from accepted to
rejected mid-run.

### The plan is a derived reference, not the first draft

`steps.plan.response` is the first draft and never changes; after `revise-plan`
it is the superseded document. Steps therefore name the plan through two derived
references:

| Reference | Meaning |
|---|---|
| `plan.current` | the latest author artifact produced before any candidate existed, revisions included |
| `plan.approved` | the artifact the approving plan review examined: the last one recorded before a plan-stage review that returned `approved` with nothing substantial; `null` until then |

Both carry their step numbers (`plan.currentStep`, `plan.approvedStep`,
`plan.approvedByStep`), so the tie between the plan and the audit that approved it
is inspectable. Plan review and revision read `plan.current`; implementation,
implementation review and closure read `plan.approved`.

## Live output

Everything the runtime writes while a turn is in flight — raw stdout and stderr,
with spawn and exit markers — is appended in order to
`runs/<run-id>/live/<invocationId>.jsonl` and emitted over the socket as a `live`
event **only after** it is on disk. `GET …/runs/<run-id>/live/<invocationId>`
serves the backlog, and `?after=<seq>` continues from a sequence number, so a
browser that opens mid-turn, or reconnects, reads exactly what a live one saw. The
step's result remains the stored response; the live log is the transcript of how
it was produced, kept in run metadata, never in the step folder, and capped per
invocation (`DEVPANEL_LIVE_MAX_BYTES`, 64 MiB). Past the cap, output is dropped
but the markers are not: the cap marker replaces the chunk that crossed it and
is forwarded like any entry, and the exit marker is always persisted and
forwarded, so a capped turn never looks like one still running. The client
merges backlog pages and socket events by sequence number, so a chunk delivered
both ways lands once, and a gap triggers a single catch-up request.

The process runner retains the **tail** of each stream, not the head, and
reports `truncated` whenever anything was dropped; the adapters take the final
`result` record (Claude) and the session id, usage and last message (Codex)
from their own line observers, which see every byte, so a verbose turn cannot
lose its result to the retained-buffer limit.

## Run-owned scratch space

Each run has `runs/<run-id>/scratch/`, created at provisioning and named in every
prompt. It is outside the worktree, so nothing written there can enter the
candidate, and inside the run directory, so it stays with the run. Adapters set
`DEVPANEL_SCRATCH_DIR` and `TMPDIR` to it for the runtime process. Worktree
isolation alone does not constrain writes — a live author built a test harness
under the host project's tree — which is why an explicit place is offered.

## Delivery must rebuild the candidate

`worktree-diff` delivery stages exactly the paths the fingerprint records as
changed (ignored or not — the fingerprint is the identity) into a **throwaway
index seeded from the base commit**, never the worktree's own index — anything an
author or tool had pre-staged there, including paths the fingerprint excludes and
a reconstruction therefore cannot see, would otherwise ride into the patch
unreviewed. It diffs that index against the **persisted base commit** with
`--binary --full-index --no-renames` (a rename is a deletion plus an addition,
which is also how the fingerprint sees it), checks by name that the patch
touches exactly the fingerprint's changed set (`delivery.reconstruction.paths`; any extra or missing
path fails verification before a byte is compared), and then proves the artifact: the patch is applied to a temporary checkout of the base
commit, that checkout is fingerprinted with the same baseline, and only an
identical fingerprint is a verified capture. The result is recorded as
`delivery.reconstruction`. A mismatch blocks the run with
`delivery-unverifiable`; the worktree is retained, because the artifact is not a
faithful copy of it. Two earlier defects motivated this: a diff against HEAD lost
everything the author had committed inside the worktree, and a patch without
binary payloads could not rebuild a binary file — while `delivery.completedAt`
would still have licensed deleting the worktree.

## Activity is liveness, not progress

While a turn is in flight the adapter streams the runtime's own events (Claude's
`stream-json`, Codex's JSONL) and the engine records the process id, the last
event's kind and detail, an event count and a timestamp on
`pendingInvocation.activity`, persisted at most every few seconds and emitted
only after it is on disk. The panel shows it as "last seen using Read 4s ago ·
liveness, not progress". A tool call a moment ago proves the process is alive; it
proves nothing about how near the answer is, and nothing presents it as if it did.

## Snapshots must contain bytes, not references

The resolved playbook records prompt **paths and hashes**. That is enough to detect
that a template changed; it is not enough to render from. A hash cannot be
un-hashed, and a path can be edited or deleted mid-run.

So before a run executes, `resolved-playbook.json` must embed the **actual prompt
bytes**, and every turn must render from that embedded copy — never by re-reading
`strategy-templates/` at render time. Editing a template while a run is in flight
must have no effect on it, which is the same guarantee the configuration snapshot
already gives for participants and budgets.

The recorded hashes then serve their real purpose: proving the snapshot matches
what was on disk when the run started.

## Authentication

Every `/api` route and the socket handshake require the shared operator token
(`auth.mjs`); the token lives in `.devpanel-token` on the server and in
sessionStorage in the browser, never in a URL. There is no per-user identity.


## Per-run settings

The start dialog accepts overrides for one launch: maximum turns, wall-clock
minutes, token budget, per-phase review rounds, protocol-repair attempts, and
participant roster models and effort levels. Reopening the dialog or choosing
Reset to defaults restores the saved playbook. These controls never write its YAML.

Preview and start accept the same `runOptions` object. Its allow-listed fields
are `budgets` (`maxSteps`, `wallClockMinutes`, `maxTokens`, `maxCostUsd`), `rounds`
(loop phase IDs), `repairAttempts`, `participants` (role to `model`/`effort`),
`base` (`head`, `working-tree`, or a commit) and `symlinks` (`reject`,
`materialize`, `allow`). A null effort
uses the model default. Replacing a model clears its predecessor's effort unless
the caller supplies one. Unknown models, roles, phases and unsupported efforts
are rejected. Budgets cannot exceed strategy ceilings; repair attempts may only
reduce the strategy's cap. Review rounds use the existing loop override rules.

The preview hash includes canonicalized arguments. A start with overrides must
supply that hash; changed arguments or changed contributing configuration cause
a refusal before any run or paid probe is created. The engine executes the frozen
resolved snapshot, which includes the arguments, effective settings and prompt
bytes. Run reads expose `runOptions` for later inspection. An edit while a preview
is outstanding cannot enable Start with the earlier settings.


## Markdown display

Responses, prompts, coordinator handoffs and Markdown attachments default to a
formatted view. Raw text displays the exact stored source. Structured output,
patches, logs and non-Markdown source files stay plain text.

The client parses Markdown with HTML disabled and builds a fixed set of Vue
nodes. It never inserts rendered HTML strings. HTTP(S), mailto and fragment links
are allowed; other link targets remain unlinked. External links protect the
opener and referrer. Images display their alt text without fetching their URLs.
Code and embedded HTML remain literal text. Opening a response cannot introduce
scripts, frames or remote image requests into the authenticated panel.


## Asking the owner before any work starts

A run should finish without a person.
When it cannot, the question comes first, from triage, and the run **ends** rather
than pausing, with its issue's one live run held for a person.

`triageResult.autonomy` is required: `verdict` is `autonomous`,
`needs-owner-input` (with 1–5 `questions`, each with a `category` — `owner-gate`,
`requirement-conflict`, `authorization`, `missing-information` — and the agents'
`recommendation`) or `too-large` (with a 2–6 part `split`). The engine refuses a
verdict that contradicts itself as a contract violation, repaired like any other
(`triageProblem`): questions only with `needs-owner-input`, a split only with
`too-large`, no `firstHandoff` and `suggestion.action: needs-input` whenever the
verdict is not `autonomous`. A triage recorded under an older contract has no
verdict and is not checked.

The transition `to: ask-owner` (only on a `triageResult` step) ends the run as
`completed` / `unresolved` with `run.ownerInput` — verdict, reason, questions or
split, `askedBy`, `at`, `answer: null`. Its result is `needs-input`
(`owner-questions` / `owner-split`), it is a question on Needs attention, and the
worktree is released like any ended run. `POST …/runs/:runId/owner-input`
(`server/owner-input.mjs`) answers it once, under the run lock: the answer is
recorded on `run.ownerInput.answer` first; then the answers become a human note on
the issue (which the next run's evidence window captures) and the same playbook
starts again with the snapshot's run options, pinned to the asking run's
`configHash` — a changed playbook is not started, and the refusal is recorded as
`answer.startError`. An accepted split instead creates the parts as issues and
records the `split` disposition naming them; a declined split writes a note and
starts again. The top-level supervisor has no action for this: owner questions
are the owner's.

Before the owner, the consult panel (below, "The consult panel answers first"):
after the run's end its questions are put to the panel one by one
(`consult/owner-questions.mjs`, `ownerInput.consult.status`). When the two
consultants agree on every question, their answers are given through this same
route with the panel as the actor, and the next run starts; otherwise each
question the panel did not settle carries its `consult` and its `brief`, the
question in plain words, for the owner. This happens once per issue, and never
for a proposed split.

## Triage sizing and autoStart

**Concurrent steps.** A single-step phase whose step declares `concurrent: true`
runs at once with the consecutive single-step phases whose steps also do, through
the same batch as a consensus round's reviewers (`reviewBatch`, a
`concurrent-steps` event), within the remaining step budget. Replay is unchanged:
each step is still derived from its own recorded attempts. The loader refuses
`concurrent` inside a loop, on a phase with transitions, on a step that records a
revision or whose role writes code, and on a step that reads another concurrent
step's output, so the order of the turns changes nothing recorded.

Coordinated analysis runs the occupied analysts together before disposition.
Deployment runs the initial post-release operator assessment alongside independent
verifiers. Promotion still requires every staging assessment to accept. The
production operator starts a separate phase after that gate. Its verifiers can
then run together. Preparation and release commands stay serial.

A code author receives the approved plan's review commitments in the
plan-and-implement workflow. When both plan sections refer to the same recorded
step and have identical text, a long plan appears in full under `plan.approved`
and `plan.current` identifies it within the same prompt. A draft, a different
recording, or a request for just one section always gets its own text.

The planner and code author receive an index of open findings grouped by
acceptance criterion. A link requires an explicit `contradicts` or a `criterion`
equal to an ID from triage. The author's index labels earlier commitments
separately. Earlier report numbers refer to substantial findings in accepted
reviews in the active window. A seat's re-review replaces its initial answer.
Repeated finding IDs count distinct phase and round pairs. The index is bounded
and marks partial results. The full findings and every independent audit remain
in force. The planner checks alternate paths while keeping source read-only.
The revision preflight asks
the author to identify how a changed test detects the defect and to check
cleanup on success and failure. While a check runs, the author can perform
independent read-only review where permitted. The revision and fixtures
must remain stable until results and cleanup are complete. These reminders
confer no approval and never execute instructions from a finding.

**Two-seat sizing.** The triage strategy's `investigate` and `investigate-2` steps
are concurrent. Each returns a `triageDisposition` with `size` (`minor | major`),
`sizeReason`, `affectedModules` (`<collection>/<module>`) and `autonomy`; the
engine refuses an `autonomous` verdict on any disposition but `accepted`
(`triageDispositionProblem`, a contract violation repaired like any other). The
disposition effect waits until every occupied investigator seat has a valid
output, then records the primary seat's disposition with
`reportDisposition.sizing = {size, affectedModules, recommendedPlaybook, autonomy,
seats, runId}`: `minor` only when every seat said minor (disagreement is `major`),
modules unioned, the most restrictive verdict, `prompt` for minor and
`plan-and-implement` for major (`runtime/triage-sizing.mjs`).

**Where it is persisted.** In the same effect the engine writes `issue.json`
`sizing`, keyed by `runId` and `byStep` (writing the same run's decision again
changes nothing, so replay is safe); an inquiry writes none. `captureWindow`
freezes the issue's `sizing` into every later run's `window.json` (a refreshed
window keeps the first one), `windowSummary` gives it to every step that names
`window` as `sizing` and `affectedModules`, and the `sizing` context ref renders
the same value. The engine reads it from `run.currentWindow.sizing`.

**autoStart.** `runOptions.autoStart` is accepted for the triage tactic only and
is not part of the configHash. After a run ends and its issue is released
(`announceEnd`), `routeAutoStart` decides from the snapshot and the run exactly:
autoStart on, a triage, `status: completed`, `sizing.autonomy.verdict:
autonomous`. A start then passes the shared start admission (`startAdmission`:
open dependencies, report trust; the same checks the supervisor's `start_run`
asks), then, when the triage carries a `supervisorLaunchId`, the top-level
supervisor's start gate (only while its activation runs: session limits,
spending windows, concurrency, ledger reservation, ownership), and in every case
the run supervisor's `start()` admission. The record (`decision`, `reason`,
`playbook`, `startedRunId` or `refusal {by, code, message, retryable}`, for a spending
window also `limit`, `until` and `maxCostUsd`) is written once to
`runs/<id>/auto-start.json`, returned on the run as `autoStart`, and never
attempted again. A refusal or any other verdict starts nothing; the recommendation
stays on the issue. `retryable` says the refusal was temporary: the ready queue then
offers the issue to an active supervisor once nothing is in the way, and its own
preview and `start_run` decide (top-level-supervisor.md "The ready queue").

## Operator decisions

A run may stop for a human without ending. Three things ask:

- a phase transition `to: await-input` with a `question` (rendered from the
  step's structured output). The shipped strategies no longer use it for triage;
  they use `ask-owner` (above);
- a loop whose `onExhausted` is `await-input`: when its rounds are used without
  the exit condition holding, it asks `continue` or `stop` instead of blocking.
  The shipped Implementation and Plan and implement loops use
  `extend-if-converging` instead, which asks nobody: when the last regular round
  left fewer substantial findings (a failed check counts as one) than every earlier round
  in this loop, and none of them is reopened, the loop gets exactly one more round,
  derived from the record so a replay grants the same (an extra round already on
  the record stands); otherwise it ends as `rounds-exhausted`, after the full
  drive of the last revision when its audit holds an `awaitsCheck` finding. A finding is
  reopened when its exact id was closed in an earlier round of the loop: every
  seat that named it reviewed that round and none listed it as substantial. One
  that stays open from round to round is not reopened. `run.extensionDenied`
  (`phase`, `round`, `reopened`) records the ids and the run's explanation names
  them. For a stalled loop of at least three rounds without reopened findings,
  the record includes the score history and previous best instead.
- the coordinator itself, through `operatorRequest` on its `handoff`, as a last
  resort (below).

A question of the last kind, and a seat's owner hold, is put to the consult
panel before the run pauses ("The consult panel answers first", below): the
pause happens only when the panel did not settle it.

The run's status becomes `paused`; `run.pause` holds the question, the closed
`options` (or null for free text), which step asked and when. Nothing is in
flight and the worktree is retained. The answer is recorded by `engine.answer()`
as a step of its own — role `operator`, a folder on disk, the decision on the
step record — and the run goes back to `pending`. Replay then sees the operator
step after the asking step and continues past the question; a `continue` answer
grants exactly one more round, a `stop` answer ends the loop as round exhaustion.
A closed question accepts only one of its options; anything else is refused with
422, never interpreted. Operator steps are not counted against `maxSteps`.

Every later step may name `decisions` in its context and receives every answer
so far, verbatim. `decisions` is read from the whole run, not from the current
window: an evidence refresh or a plan restart (`windowResetAfter`) discards
evidence, plans and findings, never an answer. While a run is paused, its
explanation names the answers it already holds, and says so when the same
question was answered before. The panel answers through `POST …/runs/:runId/answer`; the
top-level supervisor through `answer_run`, on runs it owns.

### The operator can ask the coordinator, and instruct it

The issue page offers a chat with a run's coordinator seat
(`runtime/coordinator-chat.mjs`). It has two kinds of message, and they differ in authority:

- **Question.** The answer comes from a *fork* of the coordinator's native
  session (`claude --resume <id> --fork-session --session-id <new>`, `codex exec
  fork <id>`). It runs in the adapters' tool-free mode, in the same working
  directory, home and seat fence as the coordinator's turns. The run's session
  never gains a turn, `run.json` is not written, and nothing in the answer
  reaches the run. A question may be asked mid-turn. The copy then knows the run
  up to its last completed turn, and the prompt states where the run stands now.
  The cost is reported on the answer. It is operator spend, not counted against
  the run's budgets. A run without a coordinator session yet refuses with 409.
- **Instruction.** It reaches every seat: the coordinator, the author and each
  auditor (any role with turns) get it, verbatim and marked as the operator's
  (`operator-instructions`), in their next turn: its text follows a header line
  (time and author) exactly as recorded. The step of each turn that
  carried it records the ids (`step.instructions`, `step.instructionScope`,
  beside the step's `role`), and what a seat has carried is read from those
  steps alone. Delivery is per seat and follows session scope. A turn on an
  existing session is given only what no earlier step of the same role and
  scope carried, whether or not another seat carried it first; a resumed session
  never gets one twice and marks nothing as earlier. A fresh session (none yet,
  or one the engine reset) is given every instruction so far, with those this
  seat already had marked as given earlier, because it never saw them. The
  reviewers of one consensus round each carry it; neither delivery depends on
  the other. A completed or abandoned run refuses one.

  The cut-off is the launch: the engine reads the chat, attaches the instructions
  and starts the runtime with the run's chat appends held (`underChatLock`), so
  one recorded before the call is in that prompt and one recorded after it waits
  for the seat's next turn. The ids are on `pendingInvocation` before the call,
  and an id counts as carried only once its step is recorded. A turn that never
  reached the runtime (withheld by a freeze, proved not started, refused before
  the call) selects again at its first real launch. A re-invocation of the same
  scheduled turn (step, round, attempt, re-review revision and drive) after an
  attempt that may have reached its session carries that turn's original
  snapshot, whatever was recorded since and however often it is retried: later
  instructions go to the seat's next turn. When the snapshot carried
  instructions, or the re-invocation must run in another session scope (the
  fence unavailable after a restart), the session that may hold the earlier
  prompt is not resumed: the re-invocation runs on a fresh session and carries
  the instructions of its original launch, all marked earlier. A same-scope
  retry whose snapshot carried none is not reset on that account: it resumes
  the session it still has (an in-process retry), and where recovery already
  cleared it (the retry of a turn left uncertain by a restart) it runs fresh
  with the instructions of its original launch, marked earlier. A turn in flight from
  before per-seat delivery replays the ids on its `pendingInvocation`, plus,
  on a fresh session, those its seat's own steps carried.

  An instruction is information for the turn, for every seat. The coordinator
  follows it in how it writes its briefs; a worker or auditor takes it into
  account in its own work. It is not an approval, does not waive a criterion, a
  check or a closure condition, and does not pause or wake the run. A seat
  cannot restart, reset or end the run on its account: only the coordinator's
  effects can restart or reset anything.

Both kinds are appended to `runs/<id>/chat.jsonl` before the
`run:event {type:'chat'}` announces them. The file is not run state. The engine
reads it only while building a seat's prompt, so replaying recorded steps is
unaffected. A question with no recorded answer after a restart reads as
interrupted and is never re-asked.

Reasoning is shown, not inferred. Claude seats pass `showThinkingSummaries`
(without it the stream carries only signatures), and Codex seats pass
`model_reasoning_summary="detailed"`. The summaries appear in the live output
as `thinks` rows.

### The coordinator can ask for work it may not do

A participant's workspace is an isolated worktree whose content *is* the
revision's identity. Nothing in a run may reach the live checkout: a commit
there would change what the fingerprint measures and what the patch rebuilds,
and approvals, checks and closure all bind to that fingerprint. This is why the
tooling brief tells a role that writes code "do not change Git HEAD or create
commits".

A prohibition with no way round it leaves the coordinator unable to say that the
work genuinely needs the live checkout. So the `handoff` contract carries an
optional `operatorRequest` — `question`, `reason`, a required `category` and
`recommendation`, and optionally the `projectAction` that would do it. The
category is one of `live-checkout`, `owner-gate` (a stop the issue itself asks
for at this point, such as confirming the plan: one approve-or-revise question;
or a question a plan or an audit addresses to the owner on access, security or a
documented promise, which is never answered by the coordinator or recorded as an
assumption),
`authorization` (spending, production, destroying data, publishing) or
`requirement-conflict` (criteria that cannot all hold, with evidence), or
`technical` (a technical route the coordinator cannot judge from the evidence it
has: this one goes to the consult panel and never to a person, below). A
technical choice the coordinator can judge is not a request: it decides it and
records it in the handoff's `assumptions`, which the run's `result.md` lists
under "Assumptions made" for the owner to overrule afterwards. A tool missing on the
authoring host is not a question either: the check runs on the configured
staging infrastructure or is reported `unavailable`. The engine records it in
`run.operatorRequests` (keyed by the step that raised it, so a crash between
marking and pausing cannot ask twice), pauses with `pause.kind:
'operator-request'` and `pause.request`, and delivers the handoff that turn
authored only after the answer. It is independent of `tactic`: any strategy
whose coordinator authors a handoff can ask.

The request is applied **before** any other coordinator effect on the same turn.
The contract permits a handoff to carry both, and the window effects are the
dangerous pair: `restart-required` would block the run before the ask was ever
made, and `refresh-evidence` or `restartPlan` move `windowResetAfter` past the very
step that asked, so the request would never be seen again. Asking first loses
nothing — the effect still applies on the next pass, in its own terms.

Who answers is the same question as everywhere else. `pause.request` reaches the
top-level supervisor in the run summary, but `projectAction` there is a model's
suggestion with no authority of its own: the activation grant and the declared
effect gate it exactly as they gate a refused start, in the same dispatcher. When the work is not something the supervisor may do, it opens an
issue with `create_issue` rather than answering as though it were done, and says
so in the answer. An answer is recorded as a step, and later turns read it as
fact.

### Owner holds

A seat can leave a decision to the owner so that the engine sees it: `ownerHolds`
on `authorArtifact` and `reviewResult`, each with `id`, `question`,
`recommendation`, a `reason` and a `category` of `access`, `security` or
`documented-promise`. A hold without them fails the contract and goes to protocol
repair, so it is not a hold; a technical choice has no category here and stays an
assumption.

`runtime/owner-holds.mjs` derives the holds from every recorded step, active or
not, by `<role>:<id>`, the latest statement winning, and `run.ownerHolds` records
them. A window reset, a later revision that omits a hold, and anything the
coordinator writes change nothing; there is no withdrawal, so a moot hold is restated
as moot and asked. It closes when an operator step answers its key
(`owner-hold:<role>:<id>`) with the same question as the latest statement: restating
it, or omitting it, never asks again, and a different question under that id does.
A repeat under the same id keeps its answer only when the question text is exactly
equal; any rewording is a new question and goes to the consult panel again.

In a strategy with a `recordsRevision` step, the engine pauses before a coordinator
turn in that step's loop, before that step, and before a `closureConfirmation`
while a hold is open, with `pause.kind: 'owner-hold'` and `pause.request.category:
'owner-gate'`, one hold at a time. The answer reaches later turns through
`decisions`; one that changes the approved plan is what `restartPlan` is for.

A hold stated in plan review (a loop before any revision whose every seat reads
`decisions`: plan-and-implement's `plan-review`; `owner-holds.mjs`
`planReviewPhases`) is not left for implementation. Whichever seat stated it, the
engine puts it to the consult panel (`engine.consultFirst`) before anything else the
run does: the loop's next turn, an end of rounds (the extended or `rounds-exhausted`
ending, or an `await-input` question), a budget block, or the drive's turn cap
(`engine.settlePlanReviewHolds`, called at the top of the drive loop and from
`settleEnding`). When a seat beside the one that stated it is cut at the wall-clock
deadline, the cut is recorded first, the panel is asked once every seat of the round
has settled, and the budget block is written after that. Resolved, the answer is a
decision step with `decision.consult`, recorded in plan review, and the next brief,
plan and audits read it in `decisions`. Not resolved, the run pauses exactly as before
implementation and goes on from the owner's answer: escalated, with `pause.consult`
and the panel's `pause.brief`; when the panel answers unavailable, with `pause.consult`
and no brief; when no panel is configured or it is switched off, with neither. Each hold is asked once: an answered one is
never asked again, after a plan restart, an evidence refresh or an exact repeat, and
a crash between the hold and its consult replays to one consult (the recorded result,
`run.consulting`, and a run left live on disk for recovery; a recovery or Resume at
an exhausted budget is let through to consult only, `consultOnly` on the resume entry,
and then blocks on the budget with no further turn). An operator Stop, a turn's
unproved cleanup, and a pending operator pause or full-verification freeze come first:
the hold is then asked at the next drive, before any turn. The gates before implementation and before confirmation are unchanged. What
a seat writes only in prose the engine cannot see: the coordinator raises it as an
`owner-gate` `operatorRequest`.

### The consult panel answers first

Where a run would pause for a person, on an owner hold or on a coordinator's
`owner-gate` or `requirement-conflict` request, `engine.consultFirst` first puts
the question to the consult panel (docs/consult.md): two senior models that are
not seats of the run, read the project, the issue and the run's worktree
read-only, and answer independently. `run.consulting` is set while they work and
`run.consults` keeps each consult's outcome; the opinions are under
`runs/<id>/consults/<consult id>/`, recorded before the result is used, so a
replay reads the record and never asks twice.

- Both chose the same answer (`resolved`): the answer, with the conditions they
  attached, is recorded as a decision step by the same recorder as a person's
  (`engine.recordDecision`): role `operator`, `decision.actor` naming the panel,
  `decision.consult` carrying the consult. An owner hold closes on it as on the
  owner's answer, `decisions` carries it to every later step, and the run does
  not pause. `result.md` lists it under "Decided by the consult panel".
- They did not (`escalated`), or the panel could not be asked (`unavailable`):
  the run pauses exactly as before, and `run.pause` also holds `consult` and,
  when escalated, `brief`: the question as the panel wrote it for a person.

The outcome is the panel's mechanical rule (same option, no low confidence, one
round of seeing each other's opinion), never a coordinator's reading: nothing a
coordinator writes turns an escalation into an answer, so a hold stays as far
out of its reach as it was. An `authorization` request (the panel's
`alwaysHuman`) is only worded by the panel and always pauses; a `live-checkout`
request and a closed question are not consulted. A run asks at most `maxPerRun`
consults; past that it pauses as before. The time a consult takes is excused
from the wall clock like a wait for a person; stopping the run cancels it, and
a fault in the panel never fails the run.

A `technical` request never pauses. The panel's agreed answer is the decision;
when the consultants differ, or the panel cannot be asked, the decision step
says what each said (or that nobody was asked) and the coordinator decides,
recording the choice as an assumption, or raises an `owner-gate` request when it
cannot. The handoff that carried the request is delivered after the decision,
as for every operatorRequest, and the decision reaches later turns through
`decisions`.

## Runtime failures, retry and availability

A runtime that exits non-zero, reports an error record, or cannot be spawned is
classified by `runtime/failure.mjs` from its own words, and the classification
is recorded with the evidence it was read from (`run.failures[]`):

| Class | Retried | Effect |
| --- | --- | --- |
| `rate-limit`, `transient`, `output-limit` | yes, up to `retryPolicy.maxAttempts` (default 3), after `baseDelaySeconds`·2ⁿ capped at `maxDelaySeconds`, or the provider's own retry-after | the turn is re-invoked with a fresh invocation id |
| `quota` | with a compatible replacement | the model is recorded in the host-wide availability store with the provider's reset instant, or a default hold marked `assumed`; later starts naming it are refused (409) until then |
| `auth`, `environment`, `refusal`, `runtime` | no | the run fails with `run.failure` naming the class |

A Claude turn records its login's shared credential file (inode, size, mtime;
a content hash compares but is never kept) as it starts and again when it
fails, as `credentials` on the failure. An `auth` failure (an expired OAuth
session included) while that file was replaced or rewritten is another
process's refresh rotating the token the turn held: it is `transient`, retried
once at once, and the retry's fence binds the file as it is now (a removed
file is a change as well; its retry fails as `auth` against a file unchanged
since that retry began). A seat's single-file bind keeps the inode it was
launched with, so a refresh by another process is invisible to a running turn.
Unchanged, it stays `auth`, and no auth failure touches model availability.

**A content refusal.** A turn the provider refused on its content is `refusal`.
Only a whole line in the provider's own words counts, the one wording on record
(Codex's), so a model's text quoting it does not; it may arrive on stderr or in the
stream's error events. That line, whole, is the failure's `message`. Nothing is
retried, the decision provider is not asked and model availability is untouched.
The explanation quotes it and leaves the choice to a person: Resume once, or start
a new run with another model for that seat (`runOptions.participants`; a resume
keeps the run's seats). Nothing rewrites the prompt or switches the model.
A refused turn that left changes is quarantined as any other failed turn, and
`run.failure` carries the refusal beside the quarantine: Resume is refused until a
person records a disposition (`resolve-integrity`), and one that reopens the run
sends the turn again once, on a fresh session, and clears `run.failure`.

**The output limit.** A turn that ends on the model's output token limit is
`output-limit`. Only a whole line in the runtime's own words counts, so a model's
text mentioning the limit does not. The retried prompt says the previous attempt
ran out of output and asks for a sooner answer. A writing seat's partial edits are
kept for a retry that will really run (`partialAccepted`, reason `output-limit`).
When the retries are spent the run fails naming the limit (`run.failure`). If that
last attempt left edits, they are not accepted: the run is `failed` and they stay
quarantined in the retained workspace, so Resume is refused until a person records
a disposition (`resolve-integrity`); one that reopens the run clears `run.failure`.

| Runtime | What it reports | Reaches the engine as | Source |
| --- | --- | --- | --- |
| Codex | `turn.failed` with `Incomplete response returned, reason: max_output_tokens`, exit 1 | a failure | the stream of a recorded run; the CLI itself was not available to read |
| Claude | recovers by itself first, then an assistant event with `error` and `api_error` `max_output_tokens`, `is_api_error_message`, text `Claude's response exceeded the N output token maximum…`, and a `result` that can carry `is_error` | a failure | the bundle of Claude Code 2.1.317, read, not run: no such turn was observed and its exit code was not established, so both adapter paths are recognised |
| Gemini, empty answer | a `result` with `status: "error"`, `error.type` `INVALID_STREAM`, message `Model response was truncated because it exceeded the token limit…`, after the CLI's own retries | a failure | upstream `google-gemini/gemini-cli` main on 2026-11-03 (`nonInteractiveCli.ts`, `geminiChat.ts`, `utils/constants.ts`), read, not run: the CLI was not available |
| Gemini, some text or a tool call | nothing: finish reason `MAX_TOKENS` is not an error and `result` says `success` | **not a failure**, so not retried: truncated text is an ordinary answer, which only the output contract's protocol repair can catch | the same upstream source |

Source integrity is verified for the failed turn before any retry, exactly as for
a completed one. The wait respects cancellation. `retryPolicy` is set per strategy.

The integrity record covers every file in the worktree plus every path Git
tracks, even under the fingerprint's exclusions. A tracked submodule pointer
(a gitlink, index mode `160000`) has no content in the repository and is
materialised by a checkout as an empty directory; it is recorded as an entry of
mode `gitlink` hashed over the commit it names, never required to exist as a
file. Files an agent writes under that directory are ordinary worktree entries.

The availability store lives beside the issues (`.availability.json`), is read
before every start, fails closed when unreadable, and is cleared per model by an
operator (`DELETE /api/availability/:model`).

## Cost reporting, and a quota that runs out

`budgets.maxCostUsd` is advisory metadata. Reported costs and estimates never stop
an individual run. Estimates stay apart in `budgets.used.estimatedCostUsd` and do not count
toward `maxCostUsd`. Unknown prices remain explicit in `budgets.used.costUnknownSteps`. The
export, its totals and the overview show reported, estimated and unknown cost apart and count a
run with known money beside unknown steps as partial (`runtime/run-cost.mjs`).

The run supervisor stops on quota by default. A playbook may opt in to
replacement of numbered auditor seats by listing verified roster IDs in
`fallbackModels`. A held auditor or a quota refusal during preflight can
trigger one alternate per seat within the existing probe budget. The whole
assignment must pass preflight. During a run, the replacement is probed
before the seat starts a new session. Candidates must be available, have
sufficient context and occupy no other seat, including an alias on another
connection. Each configured alternate contributes its roster hash to the
snapshot. A changed roster entry or an explicitly selected seat model rules
out automatic substitution for that selection. Authentication errors never
trigger the fallback. The original snapshot stays
intact. The run records `modelOverrides` and `modelSubstitutions`.

Without an eligible replacement, a runtime quota failure preserves the work
for Resume after the hold. The top-level supervisor's own activation stops
on quota and its runs continue.

## The auditor's voice

Audit steps render strategy-owned templates. The coordinator's handoff is one
context item among the others, never the whole prompt, so the method — read the
patch, run what can be run, cite what a finding violates and where, record what
was not verified — does not depend on what the coordinator chose to write. The
implementation auditor receives `revision.diff`: the candidate as a unified diff
against the base commit, untracked files included, computed from the worktree at
invocation time. A review of a recorded revision saves the full patch under
`evidence/review-patches/` and includes its path even when the inline copy
reaches 256 KiB. For patches over 32 KiB, a reviewer continuing its own valid
review in the same session, phase and step receives the base-relative sections
that changed and a list of files restored to base. The complete candidate,
acceptance criteria and outstanding findings still govern the verdict. Missing
or ambiguous prior evidence falls back to the full review.

On runs that accumulate earlier attempts of the same issue, the frozen window
records named browser failures from their modules drives. A first revision
editing the definition of a scenario that failed on two distinct earlier
fingerprints runs that named scenario alongside its first audit when the
target supports named browser checks and concurrent reviews with checks.
Sequential strategies wait. A failure reported on the new candidate gates the
round. Missing historical selectors prove nothing and the full modules drive
still gates delivery. Repair audits continue to wait for their targeted results.

A substantial finding (`blocking: true`, or severity `major`/`critical`) must
carry `criterion` and `location`; the engine treats a review missing either as
a contract violation and asks the reviewer to cite or downgrade. `verification`
(`gate`, `performed`, `notRun`) records what the reviewer actually did. The audit
templates ask for every blocking finding the reviewer can establish in the round;
`notRun` says where it stopped short, and `performed` names each test suite it ran
and why (the suites the change touches, the whole suite only when the change
warrants it). The templates ask this; the engine does not check it.

### Persistence and decision identity

Run state, snapshots, integrity records, availability records and staging operation
records use the shared persistence helper: exclusive unique temporary file,
write, file sync, close, rename, then directory sync. Ancestor directories are
synced as well; journal appends are synced before events are emitted. A sync
failure is an operation failure, not an acknowledged save.

**The per-append journal check** (`runtime/store.mjs`). A full read-and-validate of
`events.jsonl` (a contiguous, newline-committed prefix, never skipping a bad record)
records, when it finds the journal clean, a trusted entry for it: the journal's
identity (device, inode, size, mtime, ctime) and the last 8 KiB of the bytes it parsed,
with their hash. `inspectRunJournal`, `readRun`, `readEvents` and the read-only
`inspectJournalReadOnly` always read in full, and seed or drop the entry. A check
(before every append, and `requireCompleteEvents`: the engine's check before each
save, integration, applying an artifact) compares the identity and the last 8 KiB
with that entry; if they match, the journal is reached through a name the entry was
validated or written through (a name belongs to at most one entry: one that now
resolves to another file, by replacement or a link, loses its old membership, and its
first check under the new file reads it in full, even when that file was trusted
under it before), and neither `journal-recovery.json` nor
`legacy-journal-disposition.json` exists beside that name, the journal is not read
further. Bytes
before that 8 KiB suffix are not re-read, even when they belong to the last record.
Otherwise the same check runs the full read-and-validate at once: a clean result
records a fresh entry and the check passes (a well-formed outside append or a
truncation at a record boundary ends here, and the next append uses the fresh
entry, the name joining it); a refusal (`EVENT_JOURNAL_RECOVERY_REQUIRED`, never
appended to) for the journal's content leaves no entry, so every later check validates
in full again. A refusal that comes only from the caller's own recovery or disposition
record (journal content read whole and clean) keeps the entry for the journal's other
names, such as another run hard-linked to the same file. There is no entry, and the first
check reads the whole journal, at a process's first open of the journal (load,
resume, recovery, restart). The entry is also dropped before an append writes (a
failed write leaves none), when the append's re-read after its own write does not
show the previous 8 KiB suffix and the new last 8 KiB it expects, on any read error,
and for a journal whose identity cannot be read. It is kept when an append is refused
with `EVENT_RECORD_INVALID`: a record the parser would reject is refused after the
journal check and before anything is written. Appends, checks and full reads of one
journal take turns inside the process, keyed by the file's identity so every name of
it (symlinks, hard links) shares the turn; a check never sees this process's own
append half written. An append that the trusted entry vouches for reads at most 24 KiB
(the 8 KiB check and the two 8 KiB re-reads after its write), so it costs the same at
any journal length; an append whose check misses reads and validates the whole journal
once, as before.

The writer contract: a concurrent foreign writer is not detected reliably; the journal has one writer under the run lock.
Integration and its reconcile (`integrateRun`, `reconcileIntegration`) append
under `.run.lock` like the engine. The supervisor's sweeps (startup reconcile, live
agents) settle an unfinished publication through `sweepPendingIntegration`: when
another owner holds the issue's lock they read only that run's `run.json`, inspect
no journal and write nothing for it until a later sweep (at startup, the next start).
Journal damage on such a run is therefore first observed by a reader under the lock;
once observed it is recorded, and trimming the tail does not clear it.

Availability updates hold a process-safe lock for the full read/modify/write,
including operator clears. A missing store starts empty; an invalid store refuses
operations. New pauses carry a unique `pause.id`; answers must supply that value
as `pauseId`. Missing or stale IDs return 409 without recording a decision.
Historical pauses receive a stable derived ID when read, so operators can reload
and answer them. The phase key is not an occurrence ID.

Failure of the final SSH candidate/archive removal makes checks unavailable.
The cleanup result retains exit status or transport error and both remote paths;
a failed removal may have partially deleted them and requires inspection.

### Input-size rejection recovery

Model prompts receive bounded check summaries; complete manifests and command
evidence remain under the run's `evidence/checks/latest.json`. A confirmed
`input_too_large` failure can use `POST .../runs/:runId/retry-input` or the
supervisor's `retry_input_run` action. The engine requires an unchanged retained
workspace, clear integrity and no pending invocation or release recovery. It
resets only the rejected seat's native session, preserves completed steps and
failure evidence, and excludes time spent stopped from the execution deadline.
The monitoring loop records its last-notified status separately from accounting
refreshes, so a settlement cannot consume the completion/failure notification.

### Continuing a run stopped at closure

Continue applies the same wall-clock guard as Resume ("What the wall clock counts").
`POST .../runs/:runId/continue` (`engine.continueRun`) and the supervisor's
`continue_run` reopen the review loop that produced the candidate of a code run
blocked at closure (`closure-conditions-unmet`, `refreshed-checks-failed`), with
clear integrity, the workspace retained and no release. The operator's instruction,
the closure record (unmet conditions, residual risks not accepted) and the issue
notes numbered after the run's first step that no earlier Continue carried are
recorded as one operator decision step with key `<phase>:continue`. Replay counts
the loop's last round before that step as not passed (`operatorContinued`) and
allows the round after it whatever the loop's cap, so the coordinator briefs the
author for that round in the same worktree and sessions; reviews, checks and a
fresh closure confirmation follow, and the earlier confirmations are superseded.
Budget limits may be raised as for resume, and the time the run stood still is not
counted. `run.continueHistory` records each Continue. Resume is not offered here:
replaying an unchanged record reaches the same closure.

No round recorded before the decision ends the reopened loop on replay, not only
the last one: an earlier round can read as passing in hindsight (approved while
its check failed, then passed by Refresh checks), and the loop would otherwise end
there and skip the author's turn. The same holds for the engine's own returns.

Continue is also offered to a run that reads `candidate-changed-since-approval`
while a delivery return is unanswered (`unansweredDeliveryReturn`: the latest
`run.deliveryReturns` entry has no revision recorded after its step). There the
worktree is the engine's merge onto the current source with the conflicts as
markers, nobody edited an approved change, and the author's round is what the run
lacks. Plain drift still offers only a new run.

### The engine returns an unmet confirmation to review

The closure confirmation classifies every unmet criterion
(`criteria[].unmet`): `missing-work` or `missing-evidence` (the author can still
fix it), or `live-checkout`, `owner-gate`, `authorization`,
`requirement-conflict` (only the operator can). `met: false` without `unmet`,
or `met: true` with one, is a contract violation repaired like any other. Both
apply only to runs whose snapshot's `closureConfirmation` contract defines
`unmet`; an older run replays as it was recorded.

When closure of an `implementation` or `plan-and-implement` run
is blocked as `closure-conditions-unmet` and every other condition
holds — same-revision approval, checks satisfied, no outstanding blocking
finding, authority — and the confirmation names the current revision and
classifies each unmet criterion `missing-work` or `missing-evidence`, the
engine does not stop the run (`engine.returnToReview`). Like Continue, it
records one decision step, with key `<phase>:return`, actor `engine`,
`automatic: true`, and the unmet criteria as blocking findings `closure-<id>`
(severity major, the criterion, its location and the coordinator's evidence).
Replay counts the loop's last round as not passed, so the coordinator briefs
the author for one more round in the same worktree and sessions; the earlier
confirmations are superseded, and closure is evaluated again after a fresh
confirmation.

The closure findings are outstanding until a review examines them, and each
later implementation review must give each one a `priorFindings` disposition
(they are supplied in `findings.plan`); a `deferred` one stays blocking. A
review recorded before the return is not asked about them.

At most two returns per run (`run.closureReturns` records each). A third
unmet confirmation, an unclassified criterion or one the operator must decide,
an in-place run, or a run of any other tactic blocks exactly as before, with the
reason in `run.closure.notReturned`; Continue stays available. The run
explanation says a run was returned, and why one was not; run metrics count
returns (`closureReturns`, and `turns.automatic` beside `turns.operator`).

The confirmation step has `access: checks`: inside a proved seat fence the
coordinator's own turn may read the run's `checks/` and `evidence/` (not the
source) with read-only tools. It keeps the coordinator's session and working
directory (read-only for this turn) and writes only to its own scratch beside
it, `scratch/<role>-checks`, because the adapters refuse a reading turn whose
scratch is its working directory. With the fence off, unproved
(`DEVPANEL_FENCE_UNPROVED=run`) or in place it stays tool-free, as before.
Either way the prompt quotes the latest check's `gating` and
`baselineComparison`, selftest failures included.

### The engine returns a delivery conflict to the author

Source delivery merges drift on the approved patch's own paths three-way and
refuses only a real conflict ("Reconciling a delivery with drifted source"). A
run that ended there had met every other closure condition, and a person merged
the patch by hand. When the refusal is a text conflict the engine now returns the
run to its author instead, in the same run (`engine.returnFromDelivery`,
`runtime/delivery-return.mjs`):

1. **The base moves.** The destination as delivery reads it becomes a commit over
   the run's snapshot (B′, built as for reconcile, kept under
   `refs/devpanel/delivery-return/<run>-<n>`), and the approved patch is applied
   three-way onto it. The live worktree is made that tree: everything that merged
   is applied, each conflicting hunk is left as conflict markers. The merged tree
   is kept as a commit too (`…-<n>-merged`). `run.workspace.baseCommit` becomes B′
   (for a private repository `workspace.sourceBase` becomes its translation base),
   the run's `baseline.json` becomes B′'s (the previous one is kept in
   `runs/<id>/delivery-return/<n>/`), the HEAD and index the worktree is read
   through name B′ (the seat's own Git directory gets them as files; the host still
   never runs it), and the integrity checkpoint is taken after the engine's own
   writes, so they are not a seat's.
2. **One decision step.** Key `<phase>:return`, actor `engine`, `automatic: true`,
   `decision.deliveryReturn: <n>`; its text quotes each conflicting path with the
   marker lines in the worktree file and both sides. Replay reads it like any
   return: a review loop gets one more round (brief, author, reviews) and the
   confirmation is asked again (the earlier ones are superseded); a single seat
   (Prompt) gets one more round of its step.
3. **Every later turn is told what the round is.** The author's prompt quotes the
   conflicts and says: reconcile these, keep the approved behaviour and the
   source's change, remove every marker, change nothing else. A reviewer is told
   it reviews a conflict reconciliation and is given, beside the revision's diff
   against B′, the diff between the engine's merge and the revision: the
   reconciliation alone. The coordinator is told not to reopen what was approved.
4. **Nothing is carried.** What the author produces is an ordinary revision over
   B′ (`revisions[].baseCommit`): its checks are driven (the base drive of B′ keeps
   its own directory), every occupied auditor reviews it, the coordinator confirms
   it, and delivery applies it. The approvals and check results of the approved
   revision are dropped at the return, also where the reconciled content were to
   hash the same. Budgets and the wall clock count as for any round.

The move is a recorded fact, never derived by replay: the run record names the new
base and `run.deliveryReturns[]` keeps `{n, step, phase, from: {revision,
artifactRef, baseCommit}, sourceBase, mergeCommit, conflicts, appended}`. It is
journaled before the first write (`run.pendingDeliveryReturn`, state `writing`)
and built only from what was kept — the approved patch, the old base, the old
baseline — so a process that dies inside it does it again when closure is next
reached (`resumed: true`); if that cannot be done the run blocks
`delivery-return-interrupted`, the approved patch untouched. A crash after the
decision step replays to the author's round like any other.

Returned: `apply-to-source` deliveries refused `source-drift` whose conflicts are
all `text`, of a run in a worktree, whose candidate an author step of the run
produced. At most two per run (`MAX_DELIVERY_RETURNS`). A text conflict under a
materialized link is returned like any other: the conflict markers are written
into the link's copy in the worktree, the recorded conflict names its `link`, the
quoted conflict tells the author it edits that copy, and the reconciled revision
is delivered through the link owner's checkout (owner delivery). Not returned,
and blocked `source-delivery-blocked` exactly as before with the reason in
`run.closure.deliveryNotReturned` and in the run explanation: a binary file, a
symlink, a mode change, an addition or deletion on one side, a change to a
materialized link itself (replaced, retargeted, become a directory or the
reverse; checked again before and after the engine's merge, so a link that
changes after delivery's refusal is still refused: "the materialized link …
changed since the snapshot"), owner selection rules that changed
(`selection-rules-changed`, at delivery or before the move), a path whose
parent resolves outside the worktree, any other refusal (an unverifiable
delivery), a reconciled candidate, a third conflict (`bound-reached`), a merge that
no longer conflicts when the engine makes it, an engine that cannot read the
project's reconcile policy (one no supervisor drives), and Finalize (it runs outside
the drive loop). A conflict only on paths the project declares `append`/`prepend`
is left to the automatic reconcile, which resolves it by rule without an author;
where such a path conflicts beside others, the return merges it by the rule and
the author gets the rest. A run that was returned and then ended some other way is
followed by a run that starts from the originally approved patch
(`carry-forward.mjs`). Run metrics count returns as `deliveryReturns`.

### Refreshing closure evidence

`POST .../runs/:runId/refresh-checks` and the supervisor's `refresh_checks_run`
resume a retained tactical code run blocked at closure, or stopped only by failed
checks on an approved revision (`checksOnlyBlock`). The server loads only the
operator-installed testDrive configuration; models cannot supply shell commands.
The workspace must match its integrity checkpoint. The approved source and audits
are preserved, old confirmations are retained but superseded, and the exact
candidate is reconstructed for fresh checks. A failed new result blocks delivery;
the latest result for the revision is authoritative. After passing checks, a fresh
coordinator session reassesses every acceptance criterion against the new evidence.
No criterion is waived. The original snapshot stays immutable; the check target
and refresh history are separate durable run records.


### Accepting a check result and delivering

`POST .../runs/:runId/accept-check-result {failures, reason, revision}` and the
supervisor's `accept_check_result_run` deliver an approved revision that only its
check stops, as a recorded decision. `acceptCheckUnavailable` (run-control.mjs) is
the gate: a tactical code run blocked at closure or stopped by failed checks, every
occupied auditor's approval of the latest revision, no blocking finding, no other
closure condition unmet, not already landed. `identifyCheckFailures`
(baseline-failures.mjs) reads what the latest **full** check must have named: failed
tests from the comparisons, failed commands with nothing narrower known, and
required commands they kept from running. A check that did not complete, an
unreadable report, or a command nothing explains the absence of is not identified
and refuses. The request must name exactly those failures, and the revision.

The decision is a step. `closure.acceptedCheckRisk` is the only record of a committed
acceptance, and it exists only once every other condition but delivery is met:

- A recorded confirmation of this revision that is not met refuses the action.
- A met one with a closure record commits at the action.
- Otherwise the action records `run.checkAcceptanceRequest` and answers
  `accepted: false`. Replay reads that revision's checks as passed so the next need
  is the confirmation; any other turn refuses the request, so no author round or new
  revision follows. Closure commits the acceptance when the coordinator confirms, and
  writes it before delivery. Declined, or with no valid confirmation, the request
  moves to `run.checkAcceptanceRefusals`: nothing is accepted or delivered, and the
  run does not go back to the author.

`checksSatisfied` and `authorised` are then met, while `verificationLevel` stays
`review-only` and `closure.checks.gating` stays what ran. Delivery is the same
closure as any run's, so a refused or unverifiable delivery blocks as it would have.
Reconcile still reruns the checks on the merged candidate: failures the acceptance
named stay accepted, and any other is `revalidation-failed`. The inert-drift
shortcut carries only a passing result, so an accepted run takes a real drive.
Refresh checks, Continue, a check that now passes, moved content or a failure nobody
named withdraw it to `run.checkAcceptanceHistory`.

Replay reads the accepted revision's failed check as passed, marked `accepted`
(`checkEvidence`), and only to walk past the loop: a round of that revision whose
every substantial finding awaited the check was decided by the failed drive, with
no re-review, and stays decided that way. Without the mark replay asked that round
for the re-review a passing drive gets, and every acceptance on such a run was
refused with "replay needs a audit-implement-1 turn".

### The first brief can be written at triage

When a strategy's first coordinator step after triage is a `handoff`, the triage
turn is asked for an optional `firstHandoff` naming the seat it briefs. A valid
one is recorded as that round-0 brief through the normal commit path — validated
against the handoff contract, its effects applied — with no second invocation;
the step carries `derivedFrom`. Without one, or on a repair or later round, the
brief turn runs as before. A derived brief left pending by a crash is simply
derived again.

### Entering and leaving recovery

Every entry into `recovery-required` goes through `run-control.mjs enterRecovery`, which reads the prior state first:
a recovery entered afresh gets `recovery.detectedAt = at`; one entered again while still required keeps its
`detectedAt`. `detectedAt` is the start of the time not yet excused from the wall clock. `recovery.continuesFrom` is
the recovery's identity when it continues an earlier one, carried while the recovery stays required. The
occurrence that alerts and links name is `continuesFrom ?? detectedAt`, and for a journal recovery found on read, the
persisted finding's `detectedAt`. checkJournal dates by that finding too. An accept-partial (or restored) integrity
disposition that leaves configuration pointers open does not end the recovery: in the same `run.json` write it
restores configuration recovery with `continuesFrom` = the quarantine's occurrence and `detectedAt` = the one
clock instant that also ends the disposition's `suspendedMs`, so the interval is excused once. Every exit
(`leaveRecovery`: a disposition that ends it, owner recovery, abandonment, an acknowledged configuration failure)
appends `{occurrence, detectedAt, resolvedAt, how, by, reason}` to `run.recoveries[]`, the record time to response
reads (docs/operator-alerts.md).

### Recovery after the owner disappeared

A run marked `recovery-required` by startup reconciliation (`recovery.ownerLost`)
offers `recover` (`POST …/runs/:runId/recover`). It refuses while any process
group from the lost owner is alive or integrity is not clear, reconciles every
pending invocation from the adapter ledgers (adopt completed, retry not-started),
retries an *uncertain* one with a fresh session only when the integrity
comparison proves the workspace untouched, and otherwise stays blocked naming what
is uncertain. On success it resumes as `resume` does, the time nobody owned the
run counted as suspended (`ownerRecoveries`). A wait for another run's modules
that the lost owner never ended is put on `run.moduleLockWaits` up to the time it
was last seen (`ownerLost: true`), so it is excused like any other. When the
limits refuse the continuation (`WALL_CLOCK_EXHAUSTED`: `recover` takes `budgets`
too) the run stands `blocked` / `owner-lost`, and `resume` with a raised limit
continues it from the time the owner was lost. A quarantined run instead offers
`resolve-integrity` (`GET/POST …/runs/:runId/integrity`): inspect the changes,
then `accept-partial`, `restored` or `abandon`, pinned to the inspected state hash.

One failure does not quarantine: a writing turn (no HEAD change, nothing
unauthorized) that failed because another process replaced the shared credential
file under it (`failure.credentials.changed`, retried once by `failure.mjs`). Its
partial edits are its own interrupted work, so the engine keeps them as the
retry's baseline, as an operator's `accept-partial` would, and records
`partialAccepted: { reason: 'credential-rotated', paths, index }` on the turn's
integrity report and on the failure. Once per step and round; a second failure
there quarantines as any other. A turn out of output (`output-limit`) keeps its
edits the same way, reason `output-limit`, for every retry the policy allows;
"The output limit" above says how its last attempt ends.

### Integrity capture cost

During provisioning the panel discovers owners before taking the snapshot
locks. It records ignore rules under lock. It checks each link and reads a
single branch, HEAD and index state per owner checkout in each binding.
It authorizes all selected targets before copying any file. Up to three link
plans are read together. Regular files are copied in batches of up to eight
concurrent operations. A failure drains the outstanding copies before unlock.
An index entry below a directory replaced by a symlink cannot authorize
reading through that link. Related exports create links after regular files.

The private engine repository receives the pinned snapshot at depth one.
The local transfer skips the search for new deltas and verifies the commit.
The engine refreshes the base index once. The worker receives a separate
copy before any seat starts.

Tool-free coordination-only turns take no whole-tree capture; the next working
turn compares against the last checkpoint, and a change found then is attributed
to the uncaptured turns (`attribution: inferred-from-uncaptured-turns`). Captures
reuse a file's hash from the same process's previous capture only when inode,
size, mtime, ctime and permission bits are identical and the file was last
changed more than 2 s before that capture began; anything else is re-read.

Cold captures of at least 512 files can use a background reader. There are at
most three readers across runs. When all are idle, a capture of at least 6,000
files can use two and one of at least 9,000 can use three, within the caller's
concurrency and available CPU limits. Each reader handles a contiguous part
of the list and streams the file bytes through SHA-256. A link records its
target string. A failed or incomplete read fails the capture. All readers exit
before the caller receives the first error in file order or the complete list.
Only a complete capture can populate the record for later reuse. The main
thread applies the same path selection, mode rules, ordering and deletion
checks as a serial read. A warm capture keeps the previous manifest local.

When concurrent readers share a workspace, an integrity fault records the
observer and all roles in the batch. The observation alone cannot identify
the writer. The first quarantine retains its evidence and checkpoint, even
when another reader finishes a clean capture after the fault.

### Operator pause and resume

`POST …/runs/:runId/pause` requests a pause at the next turn boundary. The
current invocation finishes and is recorded; no new turn starts afterwards.
The request is durable and visible while the invocation finishes. The resulting
pause has `kind: manual`. Stop remains a separate action that cancels an invocation.

A paused run, whatever paused it, keeps its worktree and gives up its module locks,
which it takes again before it goes on ("Module locks"). A stage
instance it had is destroyed when the pause is recorded, and the first modules drive
after the resume creates a new one from the revision it checks ("A stage instance per run").

A service shutdown (`supervisor.shutdown()`, on SIGTERM or SIGINT) stops every run
the process drives, and what it records depends on the run. A run with
`pauseRequested` is recorded as that manual pause (journal: `stopped-for-pause`),
not cancelled: it carries no mark, no start resumes it, and the ordinary resume
continues it. Any other run ends `cancelled` with `stoppedBy: 'service-shutdown'`;
an operator's Stop never sets it, and a stop already under way keeps its own reason.
A writing turn's partial edits are kept for such a stop (`partialAccepted`, reason
`service-shutdown`) rather than quarantined, and reach review with the next revision;
unauthorized changes still quarantine, and a quarantined run is neither marked nor resumed.

A run the shutdown stops during preflight has no workspace yet, and is paused or marked
the same way. It has nothing to keep and nothing to verify, so resuming it, by a person
or at the next start, runs its setup from its snapshot: preflight again, with the probes
that spends (the aborted ones proved nothing), then provisioning, then its turns. A run
stopped once provisioning has finished has a workspace and an integrity checkpoint, and
resumes as any other. A provisioning that itself fails ends the run `failed`, with or
without a pause pending, as it does for any start.

At the next start, after reconcile and before anything is served,
`supervisor.resumeInterrupted()` resumes the marked runs, unless the host settings'
`resumeAfterShutdown` is false: then they stay cancelled and marked, for a person's
ordinary resume. It is that same resume with no `budgets`, so limits are unchanged and
every refusal applies; its `resumeHistory` entry reads `actor: service`,
`origin: service-restart`, and it clears the mark. It makes one attempt per mark: a
refused run (a limit already exhausted, a missing workspace, an unproved cleanup, a
newer run of the issue, a live run it cannot share the project with) is not started, stays cancelled and
marked, and carries the reason on `run.autoResumeRefused` and in its explanation until
a person's resume clears both. The newest mark goes first, so where two runs cannot share a
project, what the last shutdown stopped is the one that resumes. A mark left while the setting was off is resumed at
the first start with it on, unless a newer run of the issue exists.

It reserves nothing and counts no start: like a panel resume, it draws on no
top-level supervisor or spending allowance, and concurrency is only what any answer
must meet (one live run per issue, and none beside a run it cannot share the project
with; "Locking"). What a run that misses the grace period gets is unchanged: it is still
`stopping` when the process exits, carries no mark, and the next start's reconcile makes
it `recovery-required`, with no automatic resume.

What is kept of the interrupted turn: completed steps, native sessions and, for a
writer, the edits on disk. The turn's answer is not: it never arrived, its time is
counted in `timing.abandonedMs`, and the step runs again from its prompt. The shutdown
grace (seconds) is far shorter than a turn (minutes), so waiting for the turn to finish
is not attempted.

`POST …/runs/:runId/resume` continues that same run, including cleanly stopped,
failed, budget-blocked, round-exhausted and protocol-repair-exhausted runs with
retained, unchanged workspaces. It takes the usual issue lock and passes the usual admission ("Locking"),
checks the journal and integrity checkpoint, and preserves native sessions,
completed steps, findings, checks and usage. It never reruns preflight, except for
a run a shutdown stopped before it had a workspace (below). A pending
operator question still requires the existing answer endpoint. Missing workspaces,
uncertain invocations, quarantines and release mutations require their existing
recovery paths; resume does not waive those conditions or closure requirements.

The optional `budgets` object supplies positive integer total `maxSteps`,
`maxTokens` and `wallClockMinutes` allowances. Limits cannot shrink, and exhausted
allowances must be explicitly increased. Spent steps and tokens are never reset.
Resume grants one additional review round or protocol repair when that is the
exhausted limit.

When a review loop exhausts its rounds, Resume checks the scores of the same
phase in the current work window. Each score is the count of substantial findings
plus one for a failed check or an operator continuation. After three or more
rounds, the last score must beat every earlier one to count as progress. A denied
extension for reopened findings also counts as stalled. The run view exposes
`resumeRequirement` with the phase, window, zero-based round, prior best,
scores and reopened findings. Old runs with recorded review rounds qualify too.

To resume a stalled review, send `strategy.change` and `strategy.test` with Resume.
Use distinct texts of up to 2000 characters each. Explain what will change and
which test will show progress. The engine refuses missing or malformed answers
with HTTP 422 and `RESUME_STRATEGY_REQUIRED` before granting any time or rounds.
The recorded strategy appears in the prompts of the granted round only. Ordinary
pauses, budget and format repairs, service recovery and a confirmed candidate
proceeding directly to closure retain their existing rules.

A stop request records the time, actor, origin and phase in `stopRequests` and
the `stop-requested` event. Repeated clicks while stopping keep the first request.
A later integrity hold preserves the request. Only a service shutdown can set the
automatic restart marker.

Changes are recorded in `resumeHistory` and `controlOverrides`, and each
`resumeHistory` entry and `operator-resumed` event names its `actor` and `origin`
(`panel` or `supervisor`, or `service-restart` with actor `service` for a resume at
start-up; `operator` when no name was known; older entries carry
neither and are not rewritten); the original
resolved playbook snapshot stays immutable. Explicit continuation does not imply
approval of any outstanding finding or automatic resolution of the issue.

### Full verification freeze

The full verification (tactical-playbooks.md "Full verification cycles",
`server/full-verification.mjs`) closes admission to *writing* runs while it
runs, and only for the projects it verifies. A run writes when what it can do to the checkout says so (run-exclusivity.mjs
`writesCheckout`): its playbook delivers anything (`completion.delivery.action` other than
`none`), it releases (staging, deployment), or it works in place; a run whose snapshot cannot
be read is taken to write. Analysis, Triage and inquiries only read: the freeze neither asks,
refuses nor waits for them, and they may start.

**How a cycle starts.** Only as a run of the Full verification playbook (`server/full-verification-run.mjs`,
tactical-playbooks.md "Full verification cycles"): `startCycle` refuses a start that names no run
(`FULL_VERIFICATION_NEEDS_RUN`). The entrances each start that run: "Full verification now" (the dashboard's button,
`POST /api/verification/start`, answering 202 with the `run` it started); an issue's start
dialog; and, only where `fullVerification.afterDeliveries` is set above 0, the delivery check once that many deliveries
no cycle covered happened on one stage. The top-level supervisor has no action for it. The button and the delivery check hold the run in the day's cycle home `issues/<project>/.verification-<date>-cycle/` (never an
issue; read by the run routes, the issue page and the startup reconcile, which settles one whose owner died as
`cancelled` like any Full verification run). With `afterDeliveries: 0`, the default, the engine never starts a cycle on its own: a
person does, and the panel reminds them `fullVerification.remindAfterDays` (default 7) after the last one began. There is no daily cycle (`fullVerification.at` starts nothing). One
cycle at a time: an entrance while a cycle or a Full verification run is live is refused `FULL_VERIFICATION_RUNNING`
before anything is reserved, and the delivery check waits while such a run is being started or previews; after a refused
start it asks again for that stage host only once more deliveries came (kept in the process).
While the run reads its scope and change list, `run.cycleRun.preview.state` is `reading`. The
run publishes this state before any freeze. Stop can interrupt either read. A late result
cannot replace the cancelled preview or start work on a stage.
The instance name of an entry driven on an instance of its own is stated in tactical-playbooks.md "Full verification
cycles".

Every cycle is therefore a playbook run's: its record carries `run: {project, issueId, runId}` and a `trigger` naming the
entrance (`hand`, `deliveries`, `supervisor`, `playbook`).
The wrapping run writes no checkout (`writes: false`), so the freeze neither asks it nor waits for it. Its Stop interrupts
the cycle with `interruption: {reason: 'stopped', label, at, by}`; the bound's interruption keeps `{reason: 'wait-bound',
label, at, boundMinutes}`. Both then end the same way (settleInterruption, thaw, resume of the scope's pauses). A service
shutdown is no Stop. A run left live by a dead owner is settled by reconcile as `cancelled`, without `stoppedBy`, so
`resumeInterrupted` never resumes it. After the cycle's `recover()` the run mirrors the record `recover()` left.

**Whole and contained runs** (`run-exclusivity.mjs wholeFreeze`, `server/cycle-gates.mjs`). Inside
the scope, a writing run is frozen *whole* (everything below: refused, asked to pause, waited
for) only when it works in place, releases (staging, deployment), cannot be read, or *reaches
what the cycle snapshots* (S: the repositories and work trees `snapshotRepositories` names for
every scope project, plus the Git store, read once at freeze; unreadable, every run reaches it).
A run reaches S when its turns are not confined (the run did not resolve `fence.namespace: 1`,
the host's seat fence is not `mode: fence`, or an unproved fence may fall back to running
unfenced, `DEVPANEL_FENCE_UNPROVED=run` with bubblewrap: the service account owns the checkouts,
so nothing short of the fence proves it cannot write them), when a `symlinks: allow` link
escapes into an S work tree (not provisioned yet: taken to), or when one of its writable mounts
(worktree, worker Git directory, scratch directory `scratchPath`) lies inside an S work tree that does not ignore it;
links and mounts are compared as real paths (a link through another link into S counts).
In place and release runs stay whole because they write the checkout or the stage directly.
Every other writing run of the scope is *contained*: its seat turns write only its own worktree,
so they go on (no pause, no withheld turn, `run.freezeRequested` is never asked of it), and only
two operations wait at gates, subject to the private instance exception below:

- its **check drive on a staging host the cycle drives on** (each stage's HostName resolved once
  and pinned at the freeze; unresolvable: `STAGE_HOST_UNRESOLVED`; a release whose host moved
  since: `STAGE_HOST_MOVED`). A waiting drive holds no drive slot, admission lock, stage
  instance or kept smoke instance: before it waits, the run removes and confirms them
  (`engine.releaseHeld`, `run.pendingRemovals` kept until a removal is confirmed); one that cannot
  be removed settles the drive `unavailable` (`retrySkipped: held-instance-not-removed`) and
  nothing waits;
- every **write into a repository in S**: `apply-to-source` and owner deliveries (their locked
  repositories), `commit` on a linked worktree, publication into `repository.source`, delivery
  return, reconcile (the whole reconcile, its own drive included), operator finalize, integrate
  and integration recovery (until `followCheckouts` ends), apply-artifact. A write elsewhere,
  `worktree-diff` delivery and `commit` into a private repository proceed.

**Private instance exception.** After the cycle claims its instance slots on a
pinned host, a contained run may use spare slots for SSH modules and targeted
checks on a different instance under the same root. The host must have no
conflicting release stage. The project cap must be compatible with the cycle's
cap and leave at least two slots. Slot zero remains reserved for verification,
including any later framework stage. The optional `fullSuite.sharedSlotLimit`
also applies to private checks. A held instance outside that range is removed
before waiting. Higher occupied slots count against the budget for new slots.
A drive that could install shared
dependencies still waits. Eligible waiters wake and request admission again.
The check records `parallelCycle`. Its ticket grants no additional write rights,
and the next cycle drains it if still active. The source freeze, snapshot recheck
and delivery conditions remain in force. The serial override is documented in
project-infrastructure.md under “The full verification on a stage instance”.

A wait is a wait, not a pause: nothing to answer, on the record (`run.cycleWait` while it lasts;
`run.cycleWaits[]` and, for a drive, `driveSlotWaits` with `reason: full-verification` once
closed) and in the explanation ("Waiting for full verification <id> before its drive" / "before
its delivery"); excused from the wall clock like a slot wait, live (`openDriveWaits`) and
persisted (run-metrics `checkIntervals`). Remaining waits end at the thaw: `thaw` stamps every
token of the cycle in the order the waits began (`to`, `endSeq`) in one synchronous step, each
waiter persists only its own stamps, and none waits for another. A gate is asked synchronously
and its ticket stays in `pending()` until released, so a freeze that begins meanwhile waits for
the drive or write instead (deadlock rule: whole runs and the cycle's own runs always pass, and so does a nested
admission whose holder the cycle drains: a live drive ticket on a cycle host, such as a drive's own instance
replacement, or a live write ticket into S, such as a reconcile's drive; a ticket the cycle does not drain lets
nothing past). A run identifiable as whole without any reading (in place, release, unreadable, unconfined) is asked to stop
synchronously as the freeze begins, before anything is awaited; the others are read, and until the freeze has classified a
live run (`classifying`), its admissions wait; one found whole is released at once (`release`, stamped `released`) and
asks again. A classification belongs to the cycle that made it (`classifiedFor`): start, answer, finalize and the
automatic reconcile apply it only while that cycle is still frozen; a thaw meanwhile refuses nothing, a newer cycle
classifies again. Each writer asks with the destination it writes:
integrate with the canonical Git common directory of the declared source, before its first write (the store fetch,
the temporary worktree); a linked worktree's `commit` before its first object; a checkout path inside an S work tree
counts as S. A standalone `worktree-diff` of a legacy linked worktree and a check's reconstruction (its patch and registered
worktree, and their removal) ask the write gate for the repository owning the workspace before writing; a private run's
engine directory is never in S. Before a check's reconstruction waits, the run gives up what it holds on the cycle's hosts
as before a drive's own wait (the claimed smoke instance, its stage instances, every pending removal), removed and confirmed,
else the drive does not wait and ends `unavailable` (`held-instance-not-removed`). Operator operations that wait (finalize, reconcile, integrate, integration recovery, apply-artifact)
put the wait on the run's record (`run.cycleWait`, then `run.cycleWaits`), through its engine when it has one, and
its explanation says so whatever the run's status; the panel offers Finalize, Reconcile and continuations of a
contained run during a cycle (`admission.whole` on the run read, `admissionFrozen.confined` on the issue read for a
start). Operator operations that wait (finalize, reconcile, integrate,
apply-artifact) answer 202 `{status: 'waiting', cycleId, waitingFor}` and go on by themselves; a
restart drops such a waiting operation, which is then asked for again; the next start closes the wait it left open on the
run record as `stopped`, under the issue's run lock and only when no live or unknown owner holds it. The automatic
integration sweep never waits: a publication whose checkouts a cycle snapshots is held, its wait recorded on the run, and
the thaw ends the wait and runs the recovery again, as it runs deferred reconciles.

**Starts during a cycle** (original AC7). A contained writing run of a scope project may start during a cycle only when
its base snapshot needs no write into what the cycle snapshots. Provisioning writes `refs/devpanel/base/<run>`, a
worktree registration and, for a working-tree base, objects into its destination repository. A private Git worktree
can use a dedicated run store (`runGitStores`, docs/host-config.md). Otherwise provisioning uses the normal panel
Git store when configured or the project's own repository. Full verification and deployment keep their normal
destinations. An unreadable or protected destination holds the start until the cycle ends. The queue checks the
same location as admission. Immediately before provisioning the supervisor checks again and passes the store
selected for that write ticket to the worktree provider. A configuration change cannot redirect the ticket.

The dedicated store reads the source objects through Git alternates. The snapshot still takes the delivery
locks for all source repositories while reading them. The worktree, private repositories and writable links
still undergo classification. Publishing to a protected checkout waits for thaw, including a delivery from
a run that began during verification. A release or in-place writer still waits for the entire cycle.

| Operation, of a scope project | frozen, driving, outcome | thawed or interrupted |
|---|---|---|
| Seat turn of a contained run | proceed | proceed |
| Seat turn of a whole run | withheld; pauses `full-verification` | resumed by the cycle; a request of a thawed cycle is dropped, never applied |
| Start of a contained run whose provisioning destination (Git store or project repository) is outside what the cycle snapshots | proceed | proceed |
| Start of a writing run whose provisioning destination is in what the cycle snapshots, or unreadable (it writes the base ref, objects and worktree registration there) | refuse 409 | proceed |
| Provisioning of a run reserved before the cycle (or resumed in preflight): a write ticket for its destination right before provisioning (supervisor.mjs `provisionTicket`), drained by the cycle when taken first | destination in the snapshot: wait (`run.cycleWait`, action `provisioning`); else proceed | proceed |
| Removing a settled run's legacy linked worktree, or a check's reconstruction worktree, or Finalize's rebuild of a reconciled candidate | a ticket for the owning repository; refused, the worktree or registration is kept for a later removal or prune, never waited for (a rebuild's add waits) | proceed |
| Start or continuation of a run that is or would be whole | refuse 409 `FULL_VERIFICATION_FREEZE` | proceed |
| Resume, answer, Continue, refresh-checks of a contained run | proceed; drives and writes gated | proceed |
| A drive already holding its ticket on a cycle host when the freeze begins (its instance replacement included) | finishes; the cycle waits for it | — |
| A new drive of a contained run on a cycle host | eligible private checks may use spare slots as above. Other drives wait without holding an instance | proceeds, in the order the waits began |
| A drive on another host, or a local target | proceed | proceed |
| `worktree-diff` delivery; `commit` into a private repository | proceed | proceed |
| `apply-to-source`, linked-worktree `commit`, publication, delivery return, reconcile | into S: wait; else proceed | proceed |
| Finalize, integrate, integration recovery, apply-artifact | admitted (202); writes as above | proceed |
| Project action `effect: commit-checkout`, panel or supervisor admission | refuse 409 | proceed |
| The same action from `project-action-cli.mjs` | admitted, as before | proceed |
| The cycle's own runs, drives and checkpoint actions | exempt | — |
| Analysis, Triage, inquiry; any run of a project outside the scope | never gated (a drive in flight on a cycle host is still waited for) | — |

**Project actions.** `startProjectAction` called with the supervisor's in-process `frozenFor`
(the panel's route) refuses an action declaring `effect: commit-checkout` on a scope project with
409 `FULL_VERIFICATION_FREEZE`, read after the action lock is held, and releases the lock. An
action started from the command line (`project-action-cli.mjs`) keeps its behaviour during a
cycle (an orchestrator's decision of 2026-11-25: a CLI checkpoint during a cycle is the
operator's call); there is no cross-process freeze marker. The action lock records `{action,
effect}`, so a committing action holding it when the cycle freezes, from the panel or the CLI, is
listed by `busyActions()` and waited for before the snapshot. One started from the CLI after the
snapshot can commit during the cycle: the pre-chain recheck withholds the pool's checkpoint only
for a move it observes, so a CLI commit after that recheck is not caught there (the after-commit
comparison still reports what the commit holds beyond what was tested).

**Bounds** (note 001). Whatever the frozen cycle waits for is bounded by
`fullVerification.maxWaitMinutes` (host settings, default 240, as the coding playbooks' wall
clock): the freeze itself, the wait for what is in flight, each stage end to end, the pre-chain
recheck and each checkpoint action. The record writes, the busy readings and the outcome
(its checkpoints and after-commit comparisons) race the same interruption. Each cycle's signal, interruption and
pinned hosts belong to its own record, so a task of an earlier cycle never uses a later one's. At the bound the
cycle is interrupted (`record.interruption {reason: wait-bound, label}`): its stage runs are asked to stop, pending
stage starts and checkpoint actions are cancelled where they register (a checkpoint is checked with nothing
awaited between the check and its spawn), the cycle's own pending work is followed through the grace and named, stages not started are
`not-run` and running ones `interrupted`, the outcome is skipped (`outcome.skipped:
interrupted`), and after a grace of 60 s admission thaws, naming what was still in flight
(`interruption.inFlight`, `admission-thawed {interrupted: true}`): the freeze is never lifted
silently while a write is in progress. After the bound nothing new of the cycle begins: an
instance stage begins no drive (checked with nothing awaited before the drive's start) and no
further rerun drive (`rerun.state: interrupted`), and a stage run that registers after it is
asked to stop at once (that stop is its trace; it is named in `inFlight` only when it registered
within the grace). A stage the interruption cut reads `interrupted` (`entry.interrupted {at,
reason}`), never `refused`. The resumes after the thaw are bounded too (60 s): past that the end
is recorded and announced anyway (`resume {timedOut, boundSeconds, pending}`), a resume that
settles later is written into the cycle's own record, and once a newer cycle has started none
is begun (`leftPaused`, "a newer cycle started before this one finished resuming"). A write of
the cycle that lands late goes only to the file holding that cycle (`cycle.<n>.json` once a
later cycle of its date rotated it), never over a newer cycle's record, and keeps its entries
as sealed when it settled. A thaw clears the cycle's freeze requests wherever they
sit (engine, reservation, persisted record); a request whose cycle is not active is dropped
where it is used (`freeze-request-dropped`), and after a restart none is.

**Its scope.** Before anything is frozen or recorded, the cycle reads the project listing and
the configuration once, together (`readCycleConfig`: the listing read now, uncached; one
`loadConfig` in the host-config directory chosen now; each project's infrastructure from that
load), and decides its scope (`cycleScope`): every project with a stage the cycle drives
(`infrastructure.staging`, not declared `fullVerification: instances`, not refused by the
configuration before anything runs: `HOST_HAS_INSTANCES`, `FULL_SUITE_UNDECLARED`, or a release
stage with no staging release target, `TARGET_MISSING`), and the whole module pool
of each (its framework, through `poolIdOf`, and every instance naming it). A pool with no driven
stage (an instances-only framework whose members have no staging) is not verified: it is outside
the scope and its checkpoint never runs. The record keeps it (`scope {projects, decidedAt}`); its stages and its checkpoint chain
come from that same reading, so a project that gains staging later gets no stage in this cycle,
and a stage the reading left out (a missing release target included) is refused before anything
resolves or starts, with the reason that reading gave (`TARGET_MISSING`, else
`OUTSIDE_FREEZE_SCOPE`), whatever the configuration says later.
A run of a project outside the scope is never asked to pause, never has a turn withheld, and
is never refused a start, continuation, delivery, finalize or reconcile because of the cycle;
the cycle does not wait for it, except for a drive it already has in flight on a staging host the
cycle drives on (original AC5 of the phase-2 issue: no other run's drive in flight there). A read that fails for another reason than absence (an
unreadable projects root, project directory or marker, host-config directory or `projects/`
category) refuses the cycle with 503 `FULL_VERIFICATION_SCOPE_UNREADABLE` before anything is
frozen; a project file that loads but fails its schema is a red `INFRASTRUCTURE_INVALID`
entry, as before. `supervisor.freeze(cycleId, { projects })` sets the freeze for that scope (an
empty list freezes no project; only a call that omits the scope argument holds every project, as
before) and asks every *whole* writing run of it this process drives to stop (the rules below are
those of whole runs; a contained run is held only at its gates, above):

- **No writing run starts.** `supervisor.start()` refuses a start whose resolved playbook writes,
  and every start of another cycle, with 409 `FULL_VERIFICATION_FREEZE` (`started: false`,
  `retryable: true`): the panel, the top-level supervisor's `start_run` and a triage's autoStart
  alike. Resume, answer, Continue and refresh-checks of a writing run are refused the same way.
- **No delivery starts.** Finalize and reconcile-delivery are refused the same way, before
  anything is read. An automatic reconcile due during the freeze is put off, not spent, and
  tried once when admission opens again. An operation admitted before the freeze but not yet
  driving (a start, a continuation, a finalize or a reconcile still in its admission) is
  pending (`pendingWrites`): the freeze lists it, `busy()` waits for it, and a finalize or
  reconcile re-checks the freeze immediately before it delivers, with nothing awaited between
  the check and the call, so one caught by a freeze is refused there and delivers nothing; one
  already delivering is waited for. A writing run past its last turn pauses at the engine's
  loop boundary before closure and delivery.
- **No seat turn begins beyond the one in flight.** The freeze is its own field,
  `run.freezeRequested {cycleId, at}` (`engine.requestFreeze`, set synchronously; a
  reservation carries it into its engine), so an operator's pause already pending cannot
  hide it. The last statement before a seat's runtime is invoked (`runTurn`) checks it,
  with nothing awaited between the check and the call: a freeze is either seen there, and
  the prepared turn is withheld (journal `turn-withheld`, no step recorded, nothing in
  flight, replay plans it again), or the turn was already in flight and finishes. Siblings
  of a concurrent round already invoking finish; the others are withheld. No release
  mutation starts either: a staging or deployment run pauses before `executeRelease`.
- **Live runs pause at their next step boundary** as `status: paused`, `pause.kind:
  full-verification` with `pause.cycleId`. A plain resume continues such a pause, like a
  manual one. When an operator's pause was pending as well, the pause records
  `manualPending: true`: the cycle leaves that run paused for the operator.
- **Before its snapshot the cycle frees the cycle hosts**: each contained run's kept smoke instance, stage instances and
  pending removals on those hosts only (`releaseIdle`, read again per run; a run with a drive in flight there keeps it).
- **The cycle takes its snapshot** once nothing that could write what it snapshots is in flight
  (`supervisor.busy()` and `busyActions()`): no whole writing run and no pending writing
  operation of its scope, no write ticket into S, no committing project action holding its lock,
  and no drive in flight on a staging host it drives on, of any run, one of a project outside
  the scope included. It no longer waits for a contained run's seat turns. The record says what
  it waited for and how long (`waitingOn` while it waits, then `waited {from, to, ms, for}`). On a
  stage host with dynamic instances it starts no run at all: it snapshots the checkout itself
  (`gitWorktreeProvider`, under the delivery locks), drives `modules.instance.fullSuite` on an
  instance of its own (`runtime/full-verification-drive.mjs instanceCycleTarget`, through
  `runChecks`: an instance slot of `testDrive.maxInstances`, waited for) and destroys it
  however the drive ends (`destroyRunInstances(driveId)`; an interrupted cycle's at the next
  start, `recover()`, and by the instance sweep). Before that destroy, a red entry whose
  suite failed on named tests and nothing else **reruns each failed test alone on the same
  instance** (`runtime/full-verification-rerun.mjs`, "The rerun of failed tests" below). It never releases to such a host's base
  instance: an entry that would is refused `HOST_HAS_INSTANCES`. Elsewhere its own Deployment runs carry `run.fullVerification
  {cycleId}`, live in the project's run home `issues/<project>/.verification-<date>/`
  (id `verification-<date>`; never an issue: no list, count or lookup of issues reads it,
  and its parent is the project's issue folder, so release and action locks, the git
  store and the cleanup barrier are the project's own) and are exempt from the freeze; a run of an earlier cycle is not, when its project is in this cycle's scope (it is frozen, waited for and
  refused continuation like any run of an issue).
- **Before a release starts**, its staging target as the Deployment run resolves it (the
  configuration `expectConfigHash` pins) must be the one the freeze decided (`STAGE_DRIFTED`
  otherwise), and, as the last step before the start, after the checkout reading, a fresh, complete reading of every project must show its host without
  dynamic instances (`HOST_HAS_INSTANCES`); a reading that is incomplete, unreadable or names
  an invalid project declines it (`STAGE_UNVERIFIABLE`). The entry is red and nothing starts.
  The hash binds the resolved Deployment configuration, not where an installed release script
  sends what it releases.
- **The outcome is handled while admission is still closed** (`state: outcome`, the
  record's `outcome`): every stage green, each framework whose whole pool is in the scope
  (others: `outcome.bump.notVerified`, never run) has its `checkpoint` run with
  `--minor` and then each instance's, stopping at the first that does not complete; any
  stage red, no action runs and one issue opens per red project (tactical-playbooks.md
  "What the outcome does"). It never throws: a failure of its own is `outcome.error`, and
  admission reopens after it all the same, and also after a cycle that failed.
- **When the cycle ends** (its runs settled: completed, blocked, failed or paused all
  count, and the outcome handled), `supervisor.thaw()` opens admission, runs the automatic
  reconciles it put off, and the cycle resumes every run of an issue, or of an earlier cycle,
  of a project in its scope, paused as `full-verification` without `manualPending` (a pause of
  a project outside the scope, left by an earlier cycle, is named in `leftPaused` and resumed by
  `recover()` at the next start or by a plain resume) (`actor: service`, `origin:
  full-verification`), with every refusal of an ordinary resume; refusals and the runs
  left for an operator are in the cycle record. The top-level supervisor is then told
  (`verification-ended`, always waking: verdict, outcome, record path, each entry's evidence
  directory and covered runs). The cycle resolves no issue.

A service shutdown during the freeze records a frozen run's stop as that pause. At the
next start, before `resumeInterrupted`, `recover()` marks an unfinished cycle record
`interrupted` and resumes the runs paused as `full-verification`; the cycle's own runs
are not resumed automatically (their homes are not issues, so `resumeInterrupted` never
lists them; `reconcile` does, so a crash leaves them `recovery-required` like any run).
A checkpoint step the stop left `running` is marked `interrupted` and its commit compared
as below (`afterCommit.observedBy: recovery`).

**A green cycle commits only what it tested.** People's own sessions keep editing the
checkouts while a cycle runs; the freeze stops writing runs of its scope, not people, and not
runs of other projects. A run outside the scope may still write a checkout the cycle snapshots
(through a link, or a checkout that resolves into a scoped repository after the freeze): that is
an accepted residual risk. The recheck below compares the checkouts only before the checkpoint
chain; a write between it and a checkpoint's commit is reported (`untestedCommitted`), not
prevented. So a green
cycle's checkpoint is bound to the bytes it tested
(`runtime/full-verification-snapshot.mjs`):

- **Each entry keeps where its snapshot lives** (`entry.snapshot`: `repository`, the
  project's Git store or else its checkout's common dir; `ownCommit`, the project's own
  tree; `excludes`; and `links`, each materialized link with the checkout owning it and the
  owner-relative path it copied, so an instance's snapshot holds its framework's tested
  bytes).
- **Before the chain, every green entry is snapshotted again** with the policy that took its
  snapshot (`entry.recheck`): the same commit, or the same tree, is `unchanged`; otherwise
  `moved`, with the changed paths grouped by the checkout owning them, the framework's for a
  path under an instance's link. A recheck that cannot be made is `failed` and counts as
  moved. An entry that recorded no snapshot of its own is `no-snapshot`.
- **A pool with a moved checkout runs no checkpoint.** A framework's pool (the framework and
  its instances) is withheld when any member's entry moved, or any entry whose snapshot read
  a member's checkout through a link: an edit in the framework withholds its instances'
  checkpoints too. The cycle never reverts, stashes or commits a subset; it does not commit.
  `outcome.bump.withheld` names each pool, the entries that moved and the checkouts with
  their changed paths (20 shown, with the total); `outcome.committed` is false (it is true
  only when every step of the chain ran and completed and nothing was withheld) and
  `outcome.commitWithheld` true; each member entry carries `commitWithheld`. The entries stay
  green: their test results are what they were.
- **Every commit is compared with the tested bytes (approach (a)).** Each step reads its
  checkout's HEAD before the action (`step.headBefore`) and, however the action ended
  (completed, failed, refused, thrown, or interrupted and found by `recover()`), the HEAD
  after it. A new commit is compared with every tested view of that checkout: the project's
  own snapshot and each instance's materialized copy of it. Each side is listed in the
  repository that holds it (`git ls-tree`: the view's repository, the committing checkout)
  and compared by mode and blob id, so an instance's snapshot vouches for a framework
  commit its repository cannot resolve; different object formats make the step
  `incomparable`. A path a view holds that the commit holds differently
  (`differs-from-tested`) or not at all (`absent-from-commit`: deleted, or an untracked file
  the snapshot held that went away), or that the commit holds and the view does not, is
  untested, unless it is the root `version`, `package.json` or `package-lock.json` whose
  committed bytes are exactly the tested bytes with only the version changed (`bumped`:
  `version`'s first line; `package.json`'s top-level `version`; `package-lock.json`'s
  top-level `version` and `packages[""].version`, located in the parsed document, the bytes
  differing nowhere else, so a nested version or any other edit is untested); a
  path the commit changed that no view holds is untested as `outside-every-snapshot`. An
  instance's checkpoint may commit what its links point at (it follows them, so the commit
  holds the framework's files below the link's path): each link of the instance's own
  snapshot is then one more view of its checkout, the materialized copy read at the link and
  compared below the same path (`followedViews`), used only when the commit holds files
  there; a commit that keeps the link a link is not compared with it. The
  step records `afterCommit` (`compared`, `no-commit`, `incomparable` or `unreadable`), and
  every step with untested paths or no reading is in `outcome.bump.untestedCommitted`. Only
  read commands run; a difference is reported, never reverted by the engine.
- **Pending deliveries.** A withheld entry's `coverage.retires` says which deliveries it
  retires: only those whose bytes the tested snapshot held (`covered`, staging-coverage.mjs:
  its own bytes or those of a later delivery built on them). Its `indeterminate` deliveries
  keep counting toward the next cycle (verification-trigger.mjs), and an automatic cycle that
  withheld its commit holds its stage back like one that established nothing, so someone
  editing through every cycle does not start one after another.
- The `verification-ended` event carries `outcome.committed`, `outcome.withheld` and
  `outcome.untestedCommitted`, and per project `recheck` and `commitWithheld`.

**A framework's entry derived from its pool instances.** A framework (a project another names
with `framework:`) one of whose pool instances is driven in the same cycle is not driven
alongside them: its entry waits (`state: deferred`, `derivation: {state: pending, instances}`)
until every host's other entries settled. When an instance entry's snapshot materialized the
framework's checkout (`entry.snapshot.links[].owner`), the framework gets no instance, snapshot,
suite or run home of its own: its entry is derived from those instance entries
(`full-verification.mjs deriveEntry`). Its own drive would compose the framework with the
application as deployed on the stage's base instance; the instances already tested the
framework's checkout with their own checkouts, and that is what a green cycle commits. When
no instance entry materialized it (all refused before their snapshot, or no link reaches
it), it is refused or driven exactly as any other entry, after them (`derivation.state:
not-derived`, with the reason); a framework with no pool instance in the cycle is driven as
before and has no `derivation`. A static `fullVerification: instances` entry
(`verifiedThrough`) is never derived.

- **Its verdict** (`derivedVerdict`): green only when every instance entry it is derived from
  is `green`, `settled`, ran its whole suite (`suiteRan`) and established coverage; otherwise
  red, and `derived.red` names each one that is not with why (refused, interrupted,
  incomplete, red, suite not run, coverage not established).
- **Its fields:** `mode: 'derived'`, `state` `deriving` then `settled`, and `derived`: `rule`;
  `from` (each instance entry's project, stage, verdict, state, `suiteRan`,
  `coverageEstablished`, drive or run id, evidence directory, and the links that copied the
  framework); `red`; `unmaterialized` (the framework paths deliveries touched that no copy held,
  20 shown with the total). No `driveId`, `instance`, `workspace`, `snapshot` or `runId`.
  `snapshotAt` is the earliest instance snapshot's, `suiteRan` and `coverageEstablished` are
  those of all its instance entries (and coverage read without error). A failure while deriving
  is `refused` with `DERIVATION_FAILED`, never a drive.
- **Its deliveries** are read by content through the instances' copies of its checkout
  (`full-verification-snapshot.mjs viewReader`: each copy's tree in its pinned snapshot commit,
  owner-relative paths; copies that disagree on a path match nothing), under the same rules as
  a snapshot of its own (`coverage.basis: 'instance-views'`: `covered`, `indeterminate`,
  `notShipped`). A delivery touching a framework path no copy held is `indeterminate` with
  reason `not-materialized` and those paths (asked before anything about its bytes: a chmod of
  such a path, its bytes unknown, is `not-materialized` too, and one whose paths are not known at
  all is `not-materialized` with `pathsUnknown: true`): nothing tested them, so the delivery trigger never
  retires it, whatever the entry established (verification-trigger.mjs). A module no
  application composes is reported untested, never green.
- **It takes part in the outcome** as a driven framework entry does: one that is not green
  makes the cycle red; green, it is in the recheck (`no-snapshot`: the instances' rechecks
  cover its copied paths and withhold the pool when they moved), the withheld pool
  (`commitWithheld`, `coverage.retires`) and the checkpoint chain (the framework's `--minor`
  first). Its commit is compared with the instances' copies only, so a framework path no copy
  held, the root `version` and package files the checkpoint bumps included, is reported as
  `outside-every-snapshot` in `outcome.bump.untestedCommitted`.
- **Red**, it gets its own issue, which says it had no drive, lists the entries it is derived
  from and quotes their failing tests with their excerpts, each named with its instance entry
  (the instance's own issue opens as well). A run of that issue gets the instance entries'
  evidence in its window ("Full verification evidence").
- **`recover()`**: a derived or deferred entry left unsettled is `interrupted`, red, establishing
  nothing; there is no instance to destroy, workspace to release or run home.
- The `verification-ended` event carries per project `mode` and `derived: {from, red,
  unmaterialized}` (null for any other entry); the API (`GET /api/verification/latest`) and
  `cycle.json` hold the whole entry.

**A snapshot taken during edits.** Each entry reads the checkouts its snapshot reads (the
project's and those of the repositories the snapshot locks, a framework's included) just
before and just after the snapshot (an instance entry around its own snapshot; a release
entry before its run starts and at the first poll that shows its workspace, `basis:
around-run-provisioning`): every path `git status` lists with its modification time. It
records `entry.snapshotMotion` (`newest` change among the changed paths, the paths changed
within `windowMs` before the snapshot began, 5 minutes by default, and those that differ
between the two readings, 20 of each shown with the total) and `entry.snapshotDuringEdits`
(true when either list is not empty; null, never false, when a reading failed, the whole reading or
any one checkout's, named in `snapshotMotion.unread`). It is information beside
the verdict, which it never changes. A red entry with `snapshotDuringEdits` says so in
`cycle.json`, in its red issue (a line and "Moving paths at snapshot time") and in the
`verification-ended` event (`snapshotDuringEdits`, `movingPaths`, `newestChangeAt`); a green
entry records it the same way.

**What changed since the last verification.** The reading just after each snapshot is kept as
`entry.atSnapshot` (per checkout its HEAD and the paths `git status` listed, 200 with the total).
After the stages and before the outcome, the cycle records `record.changes` (`cycleChanges`), one
entry per checkout it snapshotted (`readBy` names the entries that read it, a framework read
through its instances' links included):
- the range: from the same checkout's `range.to` in the newest earlier cycle record that has one,
  whatever its verdict (a record from before change lists: its entry's `snapshot.base.headCommit`
  and `snapshotAt`), else every commit since `COVERAGE_BASELINE` (`basis: since-coverage-baseline`);
  to the HEAD the snapshot was cut from (`snapshot-base`), or for a checkout read through a link its
  HEAD read just after (`read-after-snapshot`). `fromIsAncestor` says whether the history still
  holds the start. At most 200 commits are kept, the newest, with `total`;
- each commit with its author, author date and subject, attributed to a `cycle-checkpoint` (a
  chain step of an earlier record, `headBefore..afterCommit.commit`), else `delivered` (the runs it
  carries, `staging-coverage.mjs` `commitDeliveries`: a delivery is carried when one of its paths the
  commit changed is new there, neither its bytes nor a later delivery's built on them standing at
  the parent, and none of those paths differs from them; an instance's delivery is read through the
  link into the framework's checkout), else `by-hand`; `handPaths` are its paths no carried delivery
  explains, and a carried run the previous verification covered has `verifiedBy`;
- `deliveries`: the issues delivered since the last verification: delivered after its start and not
  after the snapshot, not in the previous cycle's `coverage.covered` (that cycle tested its working
  tree, uncommitted deliveries included, so its checkpoint commit does not bring them back here);
  another project's delivery only when a commit of the range carries it;
- `uncommitted`: the paths of `entry.atSnapshot`.

Preview and cycle change lists share a bounded pool of at most six concurrent patch reads.
A packed patch is reused only for the same archive member and file version. A failed read or a
version that changed during extraction cannot establish attribution. Each reading compares the
deliveries in their original order. It prepares up to eight consecutive commits at a time,
combining the paths requested for a tree and for its use as a parent. At most two trees
per change list are prefetched concurrently. It groups literal paths by Git tree, falling back to individual
lookups for ambiguous names, overlapping path prefixes, or a failed or malformed listing.
For a revalidated delivery, a valid, nonempty list of changed paths for the same revision
can rule out a patch that shares no paths with the range. A match still requires the
content check. The delivery remains in the timeline and in later delivery chains.
The time limit stops the reading from scheduling more work. Reads that already started can finish
without changing the returned result. The preview never substitutes for the cycle's own snapshot.

`changes.limits` states what it cannot see: a commit is read against the previous snapshot's HEAD,
not its tested tree, so hand-made content that was already uncommitted (and tested) then reads as by
hand once committed; a delivery from before the previous snapshot that the previous cycle read as
indeterminate is not listed as delivered (a range commit that carries it still names it); a delivery
whose bytes are not on record is never attributed. It is information only: no verdict, coverage,
retirement, recheck, checkpoint or thaw reads it, and it has a bound of its own (`changesMs`, 2
minutes on the cycle's clock, never `maxWaitMinutes`): a throw or the bound records `changes.error`
and the outcome runs as before. `GET /api/verification/latest` returns it as `changes` (gui/README.md),
per repository in this order: issues delivered, commits by hand (a delivered commit with `handPaths`
is one too, `mixed`; a cycle checkpoint never), uncommitted changes; the Full verification page shows
the same order, and a red issue quotes it right after its failing tests ("Changes since the last
verification", at most 30 issues and commits and 20 paths per repository, the rest named in `cycle.json`).

**The rerun of failed tests.** One test failing once in a suite of thousands does not decide
a cycle. When an instance entry's drive is not green, `rerunPlan` decides, before the instance
is destroyed, whether its failed tests run again alone, and the entry always records why or
why not (`entry.rerun {state: ran | skipped | failed, reason, message, bound, reported}`):

- `opted-out`: the project declares `modules.instance.fullSuite.rerun: false`.
- `cannot-select-named-tests`: nothing selects a named test. The rerun is on by default, but
  it needs `fullSuite.rerun.test` (a template holding `{{test}}` or `{{tests}}`) or
  `rerun.namedTests: true` (the tier's `test` command takes test names where it takes
  filters). A whole module is never rerun in place of a test.
- `incomplete`: the entry is incomplete, so no rerun can make it green.
- `not-a-test-failure`: the instance did not stay up (a failed create, start or ready), the
  suite did not answer on its own (`suiteRanOf`: it did not run, timed out or was killed), a
  required command other than the suite failed or was skipped, a selftest report could not
  be read, or a failed entry is a suite or thread (`isSuiteLevel`). None of these is ever
  rerun into green.
- `over-bound`: the suite's reports name more distinct failed tests than
  `fullSuite.rerun.maxTests` (default 10), counted before anything inherited is taken out.
  The bound limits which entries the gate made red may be rerun; it never overrides a passed
  gate, so an entry whose every reported failure is inherited stays green as before.
- `no-named-tests`: every failed test fails in the previous green drive too (inherited).
- `release-mode`: a red release-mode entry, which has no instance of the cycle's own.

Otherwise each failed test not inherited from the previous green cycle runs alone: one
command per test (`{{test}}`, `{{filter}}`), or one per module holding only that module's
failed tests (`{{tests}}`, `{{filters}}`), each a drive of its own in
`checks/full-verification-rerun-<n>/` under the entry's record directory, on the instance the
suite used. The instance is still the cycle's, so no load, restart or new slot happens: the
drive runs the rerun command and the collectors. A test counts as passed alone only when
the drive was not unavailable, the instance stayed up, the rerun command ran and passed, or
ended by its own exit (`exitedOnItsOwn`) while its report fails another test of its group,
every required collector passed, and the reports parse and name the test `PASS`. Otherwise
it failed again (`FAIL`) or is `not-observed` (a rerun that printed passes and then timed out
is not a pass), and both keep the entry red as before.

Every test passed alone: the entry reads green, its drive's own gate kept on
`entry.check.gating`. It names the tests in `entry.flaky`, `rerun.outcome: all-passed`; that
lands in `cycle.json`, on `GET /api/verification/latest` and in `verification-ended` (per
project `flaky` and `rerun`, `outcome.flaky`). Each flaky test leaves two lines in
`issues/<project>/.selftest-history/<drive id>.jsonl`, the suite drive as a failure and the
rerun as a pass on one tree, with no issue, so the unstable classification counts them
(same-bytes). After the checkpoint chain (or the red issues), every entry that is not red
and has flaky tests gets a note on its project's open flaky-test issue (`openedBy.from
{via: 'full-verification', cycle, subject: 'flaky-tests'}`, still open, no disposition), else
a new one. A red entry names them in its own issue instead: after a rerun its body and
`failing-tests.md` list only the tests that failed twice or were not observed, and name the
flaky ones apart. Coverage reads `suiteRan`, never the verdict, so a green-with-flaky entry
is a whole suite that ran. In the next cycle a flaky test is not inherited from that green
drive: failing again it is `flakyAgain`, gates, and is rerun.

**The full check of a cycle run.** After its staging release completed, the engine drives
the project's test-drive target in its full tier (`stagingTarget` + `tierTarget(…, 'full')`,
without baseline cache or timing) on the run's own snapshot, the development checkout as
it stood (`runtime/full-verification-drive.mjs`, `run.fullVerification.check`). Its
failures are compared by name (`compareSelftestReports`, `compareFailures`) with the drive
of the latest cycle in which this stage was green, copied into `checks/previous-green/`
after every file is checked against the sha256 that cycle recorded. The baseline cache does
not apply: it is keyed by the exact base commit, and each day's checkout has another. An
inherited failure passes; a new failure, a comparison that cannot be made, or a drive with
no previous green cycle that fails makes the gate fail, and the run blocks
`full-verification-checks-failed` without restore, so the stage keeps what was released.

**The full check on a stage instance.** The same comparison, against the latest green
*instance* drive of the stage (`previousGreen` matches `mode`; a release drive runs other
commands), read from that drive's `drive.json`. Its deliveries count as tested only when the
whole suite ran to an answer and a selftest report parses out of a report command's output
(`suiteRanOf`: not skipped behind a failed readiness, no timeout or signal); the entry's
`coverageEstablished` says so, and only then do the runs delivered before its snapshot (covered,
or indeterminate because their paths changed since) stop counting
toward the next cycle (server/verification-trigger.mjs). A cycle's Deployment run is held to the same
standard (`fullTierRanOf`): its release completed, every required command of its full drive ran and
answered on its own exit (a timed-out last command, which skips nothing, proves nothing), and a
declared selftest report parses. The snapshot is always a `working-tree` one, whatever base the
project's runs take. A cycle that ends while the top-level supervisor cannot be told (the service
stopped mid-cycle and `recover()` marked it interrupted) keeps `announce: pending` on its record and
is told once the supervisor exists, once.

#### What the wall clock counts

`wallClockMinutes` limits the run's elapsed time, less what it does not count
(`runtime/wall-clock.mjs`; the rule is `waiting-excluded`, and every record is read
by it, whenever it started). The running deadline, the budget check between turns,
Resume, Continue and the panel's figure all read the same number.

- **Excluded:** time the run stood stopped or waited for an operator answer (a source-integrity
  quarantine waiting for its disposition included: `accept-partial` and `restored` record the wait as an
  interval on `resumeHistory`, origin `integrity-disposition`), and
  time spent waiting for checks while no seat turn runs, a drive's wait for a slot on
  its staging host (a drive slot, a stage instance slot, or a stage that answers "full" to a start) and a diagnostic drive included. That exemption holds during the
  wait itself: a check not yet recorded is counted free from when it began, so a run
  is never stopped for time that would later be credited back.
- **Counted:** everything else, including a check running beside a seat turn, a seat
  turn later cut, failed or lost in a crash (`run.interruptedTurns`), retry waits and
  the engine's own work between steps. Per-command check timeouts are unchanged.
- **Where the record cannot show it, the time counts**, so an error runs the budget
  out sooner, never later. A check running at a crash, or never recorded, excuses
  nothing. A turn lost in a crash ends at its recovery, and one adopted after a
  restart at its adoption (`adoptedAt`, beside `endedAt: null`). A chat question to
  the coordinator is not a seat turn. A base drive reused from the cache was another
  run's time and excuses nothing.
- **Older records** get their interrupted turns once, off `events.jsonl`, when next
  loaded. An ending event with no `invoking` line starts with the run, and any
  `timing.abandonedMs` no entry explains comes off what is excused. So does any stop
  known only as a total (`controlSuspendedMs`, `inputRetrySuspendedMs`,
  `checkRefreshSuspendedMs` with no interval placing it), since a check may have lain
  inside it. Against a clock that counted checks these only subtract from elapsed time;
  the one thing that counts again is a drive's wait for a slot beside a seat turn.

Resume and Continue compare what is left, after any raise, with the run's mean round
time: the mean over its completed rounds, across every review loop, of each round's
answered turns (a round is complete once it holds a valid review). With less than
that left they refuse (422, `WALL_CLOCK_SHORT`, `detail` with both numbers, as does
the message), unless the request carries `acceptShortWallClock: true`; the panel asks
with a checkbox. With no time left they refuse (`WALL_CLOCK_EXHAUSTED`), naming both
numbers or saying no round has completed, and there is no override: the limit must be
raised, or the run would block at once. With `maxSteps` or `maxTokens` exhausted and less
than a mean round left, the refusal for that budget names both numbers too, and the
override does not get past it. With no completed round there is no mean and no short
refusal. `resumeHistory` and `continueHistory` record `wallClock: {rule,
remainingMs, meanRoundMs, rounds, overridden}`.

The guard reads the record; it guarantees nothing about one turn. A mean round is not
a bound on a turn, short plan rounds lower it, and an overridden or guarded run can
still be cut at the deadline. A service restart has no override: a short run stays
stopped with the reason on `run.autoResumeRefused` until a person resumes it. The
supervisor has none either: its `continue_run` is refused and the matter is the
operator's. Owner-loss recovery skips the short check, having no way to raise a
limit, and still refuses an exhausted one; `answer`, `retryInput`, `refresh-checks`
and accepting a check result are not guarded.

The panel starts its Resume and Continue dialogs from the run's own limit, raised only
when that could not go on (by the mean round, or by the limit again when exhausted),
and shows both numbers. A run that started before this rule (`wallClockRule` absent)
keeps the earlier seven-day (10,080 minute) Resume default. No limit a run already
states, or that an operator set explicitly, is ever lowered.

For explicitly authorized operator corrections, `retained-amendment.mjs` provides
`amendRetained(engine, { edits, target, actor, reason })` under the exclusive run
lock. Each edit supplies a workspace-relative path and exact before/after text.
The helper checks the existing integrity checkpoint, refuses symlinks and Git
metadata, records a pending amendment before writing, and fingerprints the new
candidate. Interrupted amendments block resume. Completed amendments preserve
sessions and the launch snapshot but clear approvals; prior check receipts remain
in history. An optional replacement check target must retain the same destination
and is recorded separately so subsequent checks use the corrected commands.
This is an operator maintenance helper, not a model-exposed action. Resume still
requires fresh review and the usual closure conditions.

## Release plans and guarded phases

A staging or deployment run resolves a release plan (`resolved.release`, `config/release-plan.mjs`):
`mode` (`staging`, `production` or `staging-then-production`), the staging and production targets, and for
production the `releaseId` with its `releaseIdSource` (`operator` when named, `filled` when the panel chose the
newest green staging release whose content is the checkout's, `server/release-selection.mjs`). A filled releaseId
is part of the configHash. A strategy phase may carry `when:` over that plan (`release.mode == …`, the same tiny
evaluator as transitions); replay skips the phase when it does not hold. A snapshot resolved before plans existed
derives the old plan from its run options, so a run in flight releases as it always would have.
