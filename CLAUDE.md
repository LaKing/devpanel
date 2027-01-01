# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

It describes devpanel itself and names no installation. An installation's own notes (its applications,
containers, procedures, people and history) live beside it in the git-ignored `CLAUDE.local.md` and
`host-config/docs/`; read them when they exist. Run seats get them through the host settings'
`seatGuidance` (docs/host-config.md "Seat guidance"): frozen into the run's evidence and named in the prompt.

## What this is

devpanel: a self-hosted panel (Node 26 + Express 5 + socket.io backend, Vue 3 + Vuetify 4 front end) that runs
multi-agent "playbooks" against issues filed on the `<projects-root>/*-project` directories of its host (or the directories
the host settings' `projectDiscovery` finds, `2026/shop` → `2026-shop-project`; `project-path.mjs`). A run drives
Claude Code / Codex CLIs as coordinator, author and auditor through a declarative phase interpreter, in an
isolated git worktree per run. A separate *top-level supervisor* (a single long-lived model session) can open
issues, preview and start runs, and watch them.

Everything is plain files: human-authored config is YAML, machine-written state is JSON. There is no database.

## Tactical playbooks

Read `docs/tactical-playbooks.md` before changing playbooks, coordinator effects, evidence windows or release operations. The normal catalogue now has Analysis, Triage, Implementation, Plan and implement and Deployment, plus the engine-only Full verification (the cycle as one run, `full-verification-run.mjs`); a staging release is a Deployment run in its `staging` environment (the default). Prompt remains; refactoring is Plan and implement with its `refactoring` intent (the Refactoring playbook was removed 2026-12-23); the legacy pingpong and one-time migration playbooks were removed (2026-09-25), the Staging playbook (2026-11-07). Default seats: Opus 5.5 at medium coordinates and writes; coding playbooks occupy `auditor-1` with Fable 5.2 at medium (GPT-6.2 Sol stays the second seat of Triage, Analysis and Deployment). Optional seats are omitted unless occupied; consensus requires every occupied auditor on the same artifact. Only the engine executes configured release mutations.

## Project infrastructure

Boilerplate application infrastructure is configured in `projects/<id>.yaml`.
Read `docs/project-infrastructure.md` before changing container access, staging
test drives, deployment inspection or participant infrastructure guidance.
Every configured application has one staging container and at least one
deployment container. A configured application's project file documents its source/framework
ownership, SSH access, logs and isolated staging procedure. Do not assume projects
cannot run because they cannot run on the authoring host; use configured staging.
Deployment containers are for inspection during authoring. Candidate tests must
use the exact revision and must never call live-checkout deployment scripts.

## Commands

All npm scripts run from `gui/`:

```sh
./install.sh                 # once: deps, self-signed cert, production build, render systemd unit
./start.sh dev               # Vite HMR (5173) + API. Open the Vite port for /api and /socket.io proxying.
./start.sh                   # production, one process serving dist/ on :443
systemctl restart devpanel   # how server/ changes take effect when running as a service (Node loads server/ once)

npm test                     # every suite; nothing in it can reach a real runtime or spend money
npm test -- engine           # suites whose filename contains "engine" (e.g. control, config, top-supervisor)
npm run visual               # Chromium layout suite; needs ./tools/install-browser.sh first, else it skips
DEVPANEL_REQUIRE_BROWSER=1 npm test   # fail instead of skip when Chromium is missing

npm run config:check                              # resolve every playbook offline (load only, no probes)
npm run config:check -- implementation --preflight   # one playbook in full, with harness probes
npm run preview -- <playbook> [--issue <project>/<id>] [--prompts]   # dry-run a run, reads config only
npm run publish:check        # does the tracked tree name this installation? greps it for host-config/publish-denylist.txt
                             # (tools/publish-check.mjs; no denylist, nothing to find)
npm run --silent selftest-history -- --project <id> [--test <name>]   # recorded selftest outcomes and which tests read
                             # as unstable, with the drives that made them so, as JSON; read-only (tools/selftest-history.mjs)
npm run --silent drive-records -- --project <id> --from <utc> --to <utc>   # the test drives that began in a period: drive time, slot wait and
                             # result, as JSON; read-only, beside tools/staging-host-sampler.sh's samples
                             # (tools/drive-records.mjs; docs/project-infrastructure.md "Measuring a host during concurrent drives")
npm run --silent retire-refs [-- --project <id>] [--apply]   # per repository, the refs/devpanel/* the retention rule would
                             # retire and why the rest stay, as JSON; read-only without --apply (no lock, nothing written);
                             # --apply retires them in one transaction per repository under its delivery lock; exit 1 on any
                             # enumeration error or Git warning (tools/retire-refs.mjs; execution-contract.md "Retiring refs/devpanel/*")
npm run --silent attention-times [-- --from <utc> --to <utc> --project <id>]   # time to response of waits on a person, before/after
                             # operator alerts and by alerted, as JSON; read-only (tools/attention-times.mjs, docs/operator-alerts.md)
npm run --silent handoffs [-- --project <id> --from <utc> --to <utc>]   # what issues waited for between triage and their first coding run:
                             # time to start, eligible idle, blocker shares, phases, the oldest eligible issue per project, as JSON;
                             # archived included, read-only (tools/handoffs.mjs; docs/top-level-supervisor.md "From triage to coding")
npm run --silent overview [-- --project <id>]   # run outcome metrics as JSON (generatedAt, scope, rates with
                             # of/total/means), archived history included; read-only, no session (tools/overview.mjs)
npm run --silent runs -- --project <id> [--from <utc>] [--to <utc>]   # one JSON line per run of the project whose startedAt is in the UTC window
                             # (YYYY-MM-DD, days inclusive, or an ISO UTC time ending in Z with optional seconds and at most 3 fractional digits;
                             # none: every run), open and packed issues, ordered by run id:
                             # issue, runId, playbook, configHash, status, outcome, agentMs, operatorWaitMs, checksMs with its coverage, turns, cost (reported usd,
                             # estimatedUsd, unpriced and estimated steps, pricing priced | partial | unpriced; runtime/run-cost.mjs), tokens, cause, the next run on the issue; each input it cannot read is one {"unreadable","error"} line;
                             # a last totals line counted as overview counts; read-only, no session (tools/runs.mjs; exit 1 only when the project has no directory)
npm run --silent supervisor-calls -- --from <YYYY-MM-DD> --to <YYYY-MM-DD>   # the top-level supervisor's calls per started run
                             # for a stated period (inclusive UTC days) as JSON, from the ledger and run records, with what the
                             # ledger covers; read-only, no session (tools/supervisor-calls.mjs)
npm run --silent consult -- --project <id> --question <file> [--issue <id>] [--run <id>] [--recommendation <text>] [--mode brief] [--plan]
                             # one consult of the panel's occupied seats (docs/consult.md; --seat <seat>=<model>[@<effort>] changes one for
                             # this consult, --seat <seat>= empties it), result as JSON; --plan prints seats,
                             # readable roots, masks and the prompt and invokes nothing; otherwise PAID and needs DEVPANEL_LIVE=1
npm run contract             # launches the INSTALLED claude/codex CLIs to prove they still honour
                             # CLAUDE_CONFIG_DIR / CODEX_HOME. Local, read-only, spends nothing — but it
                             # is outside `npm test` because that suite may not reach a real runtime.
npm run policy:gemini        # free: hands the adapter's generated policies (auditor, and the writer with
                             # read-only roots) to the INSTALLED Gemini CLI's policy engine and records its
                             # decisions under live/reports/; the fence check binds the auditor hash to a live turn
npm run live                 # PAID live checks; refuses without DEVPANEL_LIVE=1 and an invocation ceiling
npm run live -- --harness gemini --model <wire> --fence   # PAID, one turn: asks a read-only role to
                             # write, run a command and change its own mode; the verdict is read off
                             # the filesystem, not from what the model says it did
npm run live -- --harness codex --model <wire> --efforts low,medium,high,xhigh,max --max-invocations 10
                             # PAID, 2 turns per level (fresh + resumed), at most 2 × levels ADAPTER invocations
                             # (no retry loop here; the CLI's own internals are not bounded). A level counts only
                             # when the whole session check passed AND the runtime's OWN session record names that
                             # level and model for both turns (codex rollout `turn_context`); the model's answer is
                             # never the evidence, and how the backend interpreted the level is not observed.
                             # --effort <one> for a single level; --resume-effort <other> requests a different level
                             # on the resumed turn (equal levels cannot tell honoured from inherited) — that run
                             # verifies the SWITCH and no level, and the report says so under `efforts.switch`;
                             # `attempted` means the ledger holds an invocation at that level. The cap must cover
                             # 2 × levels or it refuses before spending
npm run live -- --harness claude --model claude-haiku-4-5 --repo-broker --max-invocations 2
                             # PAID, one writer turn: in a private-repository worktree inside the fence, edit + git commit
                             # (worker Git dir) and one db_query through the broker's MCP shim (fake database); verdicts
                             # from the Git directories and the broker's evidence
npm run live -- --harness claude --model <wire> --tooling --project devpanel-project --max-invocations 1
                             # PAID, one read-only turn: the project's workspace.tooling mounts and declared commands
                             # inside the fence, offline; per path confirmed / refuted / not-run (isolation unavailable)
npm run live -- --jev        # PAID (~$0.00002), one request to the Jev decision provider; needs DEVPANEL_LIVE=1
npm run live -- --jev-integration   # PAID (~$0.0001), three requests: each rollout phase's real questions to Jev; DEVPANEL_LIVE=1
npm run live -- --openai-decisions  # PAID, one request to decisions/openai.yaml; DEVPANEL_LIVE=1. Needs a key at ~/.config/openai/key
```

Never run `install.sh` or `start.sh` as root; the service and everything else run as the project owner
(the user that owns the checkout). Port 443 works via `cap_net_bind_service` on the node binary (`gui/tools/install-node.sh` pins and installs it).

Tests use a homegrown runner (`gui/test/run.mjs`): each `*.test.mjs` default-exports `async (t) => {}` and
uses `t.section / t.ok / t.eq / t.skip`. Skips are counted separately from passes on purpose. Config tests
copy the real `roster/ strategy-templates/ playbooks/ schemas/ harness/` into a temp sandbox via
`test/helpers.mjs`; they must never touch `issues/`. Preflight tests inject `fakeProbe`, so nothing is spawned.
The runner points `DEVPANEL_HOST_CONFIG_DIR` at an empty directory and `DEVPANEL_PROJECTS_DIR` at one holding
only an empty `devpanel-project/`, so no suite reads the host's own configuration, settings or projects; a suite that
tests them names its fixture directory explicitly.

Diagnostics go to `logs/devpanel.jsonl` (tail it), with the journal as a secondary log.

## Layout and who edits what

| Path | Holds | Edited by |
|---|---|---|
| `harness/*.mjs` | runtime adapters (`claude`, `codex`, `gemini`, `antigravity`); the contract is `harness/README.md` | developers |
| `roster/*.yaml` | concrete models bound to a harness, with `efforts` and `verification.status` | operators |
| `strategy-templates/<id>/` | `strategy.yaml` (roles, phases, loops, review policy, completion) + `prompts/*.md` + `intents/*.yaml` (prompt overlays per kind of work, keyed by step id) | operators |
| `playbooks/*.yaml` | a strategy bound to participants (or, `kind: engine-only`, no seats and its own engine `phases`: resolved, checked and previewed; started only when the phases name an engine program, `config/engine-operations.mjs`, which today is the full verification's, `full-verification.yaml`; docs/tactical-playbooks.md "Engine-only playbooks"), budgets, `checks.requirement`, `autoClose`, default `intent`. The normal catalogue contains `analysis`, `triage`, `implementation`, `plan-and-implement`, and `deployment` (staging releases are its `staging` environment); older IDs remain available for compatibility | operators |
| `consult/panel.yaml` | the consult panel (`gui/server/consult/`, `schemas/consult-panel.schema.json`), *Consultation* on the Playbooks page: its seats (`consultant-1..3`, each optional, at least one occupied; roster models with efforts), rounds, bounds per run, `alwaysHuman` categories, further `readOnly` paths and `deny` masks; a `host-config/consult/panel.yaml` replaces it whole; read at every consult, never part of a run's snapshot; see `docs/consult.md` | operators |
| `decisions/<id>.yaml` | advisory decision provider (`jev`: TypeSafe Jev, the default; `openai`: the OpenAI Decisions API, beta; `model`: a verified roster model through its CLI, `decisions/model-oracle.mjs`), its client `kind`, endpoint, `credentialRef`, `threshold`, pricing (`decision-provider.schema.json`); `decisions/active.yaml` (`provider: <id>`) selects the one active provider, Jev when absent; see `docs/decisions.md` | operators |
| `projects/<id>.yaml` | optional per-project source repository and integration branch, workspace policy (`base`, `symlinks`, `excludes`, seat `tooling` mounts and commands, `generatedFiles` left out of the candidate), infrastructure, local `checks` (a project without SSH staging; docs/project-infrastructure.md "Local checks") and `actions` (`project.schema.json`) | operators |
| `host-config/` | an installation's own `projects/`, `roster/` entries naming a login or carrying its dated verification evidence, `roster-pricing/`, `playbooks/` and `decisions/` overrides, release `releases/<site>-targets.json`, `live-reports/`, `settings.json` (its defaults: projects root, proxy users directory, script header markers, test-drive unit user and drive cap per staging host, forbidden prefixes, seat guidance; opt-in, all off by default: `projectDiscovery`, `dataRoot` (issues, logs, cert, token and host-config outside the checkout), `gitStore` (`runtime/git-store.mjs`), `nestedRepositories: include`, `operatorLanguage`, `harnesses.disabled`, `fence.readOnly`, `selection.allowedHomePaths` — the last two are refused when they reach a login entry of the home or the panel's data, `runtime/private-paths.mjs`; `config/host-settings.mjs`, `host-settings.schema.json`), `publish-denylist.txt` (what `npm run publish:check` must not find in the tracked tree) and `docs/`; git-ignored, `DEVPANEL_HOST_CONFIG_DIR` (relative to the config root; default `<config root>/host-config`, `config/host-config.mjs`). Each category is the union with the in-tree directory by file name, the host-config file winning (reported as shadowed). `examples/host-config/` shows it; `tools/migrate-host-config.mjs` (run by a person, never by a run) moves tracked files there and carries out a move manifest (`tools/host-move/manifest.json` when one is shipped). See `docs/host-config.md` | operators |
| `schemas/*.schema.json` | JSON Schemas every layer above must satisfy (validated with ajv) | developers |
| `issues/<project>/<date>-<slug>/` (under `<dataRoot>/issues` when the host settings name a data root) | issue.json, flat `NNN-<slug>/` steps, `runs/<run-id>/` state, `.archive.json` (all of `issues/` is git-ignored host data, never committed with code). An agent step folder holds only `response.md`; which run a step belongs to is read from the runs' records (`step.run` on the issue API), never written into the folder. When a run ends the supervisor writes its `NNN-result/` (`result.md` account + `changes.patch`), keyed `run-result:<runId>` so a later end rewrites it in place and agent input excludes it by provenance (`server/run-result-step.mjs`), unless the run starts with `runOptions.accumulate` (*Accumulate results from previous runs*): then earlier runs' products are frozen into its window (`runtime/prior-runs.mjs`, execution-contract.md "Earlier runs") | the engine / the API |
| `issues/.supervisor/` | top-level supervisor `state.json`, its chat `chat.jsonl` (or the `chat-<ts>.jsonl` that `state.chatFile` names), `prompts/<invocationId>.json` (what each call was sent, kept beside the state and out of it, 14 days), adapter ledgers, owner lock (git-ignored) | the supervisor |
| `docs/` | `execution-contract.md` and `top-level-supervisor.md` are the design authority | developers |
| `skills/devpanel/` | Claude Code skill + `devpanel.mjs` API client for conversations in any project (open, status, result, note, answer; never starts a run); linked as `~/.claude/skills/devpanel` | developers |

`docs/execution-contract.md` is the normative spec for runs, fingerprints, reviews, verification, closure,
locking and preview. Read it before touching `gui/server/runtime/` or `gui/server/config/`. `gui/README.md`
documents the HTTP/socket API, issue storage rules, the front-end conventions, and the test tiers.

## Server architecture (`gui/server/`)

Read `docs/server-architecture.md` for the full module-by-module specification. High-level map:

- **HTTP, auth and issues:**
  - `index.js` — Express + socket.io over TLS, auth (`auth.mjs`, `proxy-user.mjs`, `local-login.mjs`), staleness banner (`staleness.mjs`), mounts routes (`index/*.mjs`, see "Module parts" below).
  - `issues.js` — directory-backed issue and step storage; identity is the directory name; records `openedBy` (`opened-by.mjs`), `issue.dependsOn` (`issue-dependencies.mjs`), `issue.priority`.
  - `project-actions.mjs` — operator scripts on the live checkout (`checkpoint.sh`, project-configured actions).
  - `playbook-seats.mjs` — Playbooks page (`/playbooks`) seat-override API (`host-config/settings.json`).
- **Config and playbooks:**
  - `config/load.mjs` — filesystem + schema resolution into an immutable resolved playbook; `config/preflight.mjs` (`assertLaunchable`) probes harnesses; `config/run-options.mjs` allow-lists per-launch overrides.
  - `config/release-plan.mjs` + `release-selection.mjs` — staging/deployment release targets and selection.
- **Runtime engine and execution:**
  - `runtime/engine.mjs` — replay-driven phase interpreter (`when:`/`until:` evaluator, concurrent reviews, smoke/targeted/modules check tiers, `runtime/instance-drive.mjs`, `runtime/stage-instances.mjs`, `runtime/dependency-sync.mjs`, `runtime/sync-records.mjs`).
  - `runtime/store.mjs` — durable run state under `<issue>/runs/<run-id>/` (`run.json`, `resolved-playbook.json`, steps, live output streams, revisions, plan refs).
  - `runtime/launch.mjs` — run reservation and git-worktree provisioning by base policy (`workspace.base`).
  - `runtime/structured-output.mjs` — string-aware JSON scanner and schema validation for seat responses.
  - `runtime/process.mjs` — child-process spawning with process-group cancellation; `runtime/platform.mjs` — host OS probes.
  - `runtime/triage-sizing.mjs` + `auto-start.mjs` + `start-admission.mjs` — two-seat triage sizing and automatic run start.
  - `runtime/coordinator-chat.mjs` — operator chat with a run coordinator.
- **Checks, fingerprints and delivery:**
  - `runtime/checks.mjs` — candidate check runner (temp worktree rebuild, remote SSH/confined drives, baseline failures, `runtime/diagnostic-drive.mjs`).
  - `runtime/working-tree.mjs` + `runtime/fingerprint.mjs` — untracked tree snapshot and revision sha256 identity.
  - `runtime/source-delivery.mjs` + `runtime/integrate.mjs` — default `apply-to-source` delivery and operator-approved `commit` merge.
  - Recovery and return flows: delivery retry, `continue` on closure block, `acceptCheckResult`, `returnToReview`, `returnFromDelivery` (`runtime/delivery-return.mjs`), and checks-only stops.
  - `runtime/path-overlap.mjs` + `runtime/module-pool.mjs` + `runtime/module-locks.mjs` + `runtime/module-hooks.mjs` — cross-run overlap detection, framework/instance module locks and hooks.
  - `runtime/stored-results.mjs` + `runtime/engine/stored-drive.mjs` — the framework's stored selftest results in a modules drive: given, read strictly, claimed per content, voided on failure, written back at delivery (docs/project-infrastructure.md "Stored selftest results").
- **Full verification and staging:**
  - `full-verification.mjs` + `full-verification-run.mjs` + `verification-output.mjs` — Full verification cycle orchestration, playbook execution and drive output streaming.
  - `staging-coverage.mjs` — content-based mapping of delivered runs carried by a staging release.
- **Supervisors, consult, decisions and broker:**
  - `supervisor.mjs` — issue-run lifecycle (one live run per issue, durable, stoppable, run deletion, manual landings).
  - `top-supervisor.mjs` / `top-supervisor-service.mjs` / `supervisor-response.mjs` — management-plane top-level supervisor (`supervisor-summary.mjs`, `ready-queue.mjs`, `recommended-starts.mjs`, `supervisor-context.mjs`, review-rounds wake, failure isolation).
  - `handoffs.mjs` — what issues wait for between triage and their first coding run (`issues/.handoffs/`).
  - `consult/` — senior consult panel (`docs/consult.md`).
  - `decisions/` — advisory decision provider (`docs/decisions.md`).
  - `inquiry.mjs` — supervisor technical inquiries stored as issues.
  - `broker/` + `harness/mcp-devpanel.mjs` — environment-scoped MCP broker for run seats.
- **Spending, metrics and alerts:**
  - `runtime/call-cost.mjs` + `runtime/ledger.mjs` + `runtime/spending-policy.mjs` — token cost estimation, append-only spending ledger and calendar spending windows.
  - `runtime/run-metrics.mjs` — convergence measurements derived from run records.
  - `notifications/` — operator alerts (`docs/operator-alerts.md`).

## Module parts

A large module is kept in several files. The module file stays the entry: importers and tests name it, never a part. Its
parts are in the directory of the same name (`runtime/engine.mjs` and `runtime/engine/`). The goal is a file shorter than
250 lines; one long function is the usual reason for a longer one. Three forms exist:

- **Plain parts**: top-level functions and constants in part modules, which the entry re-exports (`runtime/launch.mjs`,
  `runtime/checks.mjs`, `runtime/store.mjs`, `runtime/run-explanation.mjs`, `runtime/baseline-failures.mjs`,
  `runtime/ref-retention.mjs`, `runtime/run-metrics.mjs`, `runtime/remote-check-process.mjs`,
  `runtime/full-verification-snapshot.mjs`, `runtime/module-locks.mjs`, `config/load.mjs`, `staging-coverage.mjs`, `issue-bundle.mjs`,
  `supervisor-summary.mjs`, `runs-api.mjs`, `infrastructure.mjs`, `project-actions.mjs`, `harness/claude.mjs`, `harness/codex.mjs`,
  `harness/gemini.mjs`, and the helpers of every module below). An adapter's `invokeOnce` stays in the entry; the steps
  of a turn that stand on their own are in `harness/<id>/turn.mjs` (Gemini: what follows the launch in `harness/gemini/outcome.mjs`).
- **Class parts**: the methods of a class in `export class <Part>` files, installed on the class with `installParts`
  (`class-parts.mjs`, which refuses a method defined twice). The `Engine` is kept this way (`runtime/engine/`).
- **Factory parts**: a factory function (`createSupervisor`, `createTopSupervisor`, `createFullVerification`,
  `createCycleRuns`, `createConsult`, `createNotifier`) or a module with state it reads when it loads (`issues.js`,
  `index.js`) creates one shared object (`sup`, `ts`, `fv`, `cr`, `cs`, `nt`, `store`, `ctx`). A part is
  `export function <name>Part (shared) { ... return { ... } }` and reads every name of another file as `shared.name`.
  A variable that more than one file assigns lives on the shared object only. A part holds no module-level state, so
  each copy of the entry has parts of its own (tests import fresh copies, `issues.js?x=...`).
  The route files of `index.js` (`index/`) register their routes when they are installed: the order of the install
  lines is the order in which Express matches.

Rules: a part never imports its entry. Code that depends on its file location (`import.meta.url`, a relative dynamic
`import()`) must count the part's directory. Put a new function in the part that owns its subject.
The service loads a changed adapter entry again at the next start of a run (by the entry's modification time), but a
changed adapter part only at a restart of the panel, like `harness/shared.mjs`.

The front end follows the same goal: a page or dialog is a short entry (`views/IssueView.vue`, `views/ProjectIssuesView.vue`,
`components/StartRunDialog.vue`), its parts are components in a directory of its own (`components/issue/`,
`components/project/`, `components/start-run/`), and state and functions without markup are composables
(`src/composables/`).

## Harness adapters (`harness/`)

A harness is a runtime, not a model or provider. A roster entry's `account` is another PERSON's login on the
same provider (several people share one panel): it gives that entry an isolated `CLAUDE_CONFIG_DIR` /
`CODEX_HOME` named `account-<name>`, clears every inheritable credential so an un-logged-in directory fails as
unauthenticated, and is mutually exclusive with `endpointRef`/`credentialRef` (login vs provider). Each person
logs in once by hand against that directory. `npm test` proves the account reaches the spawned process (a fake
CLI records its environment, with ambient credentials seeded so the clearing cannot pass vacuously);
`npm run contract` proves the installed CLIs still honour the variables at all (`CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, `GEMINI_CLI_HOME`) — an isolated home reporting a
LOGIN fails rather than skips, since that is exactly the regression. The account is part of the connection identity, so one login's
probe never vouches for another's, and changing it archives the supervisor's native session instead of resuming
it. The account/provider conflict is enforced in `roster-model.schema.json` (account implies `profile: default`
and forbids endpoint/credential refs), not only in the adapter. `overview.bySeat` groups by roster entry, not
by account — per-account totals would need an explicit `byAccount` grouping, which does not exist. `deepseek-flash` is the `claude` adapter under its `deepseek`
profile with endpoint/credential substituted from roster *references* (`env:NAME` etc.); credential values
are never stored, logged or written to run metadata. Adapters export `id`, `capabilities`, `probe()`,
`invoke()` and `reconcile()`. `claude` and `gemini` pre-assign session ids (`--session-id`, resumed by that
exact uuid — never `latest` or an index); `codex` discovers them after
the first exec, so reconciliation after a crash needs the `marker` embedded in the session.
`gemini` is a real adapter rather than a profile (Google publishes no Anthropic-compatible endpoint) and its
permissions are an ADMIN-tier policy file written per invocation, because its plan mode auto-approves its own
exit in headless runs and so cannot fence anything. Mode transitions, subagents, skills and MCP are denied for
every seat; write and shell tools reach only the source writer; the supervisor gets no allow rule at all.
The runtime fails OPEN around that file — it drops `--admin-policy` with a warning when `/etc/gemini-cli/policies`
holds any TOML, a malformed one only warns, a missing one is ignored — so the adapter checks that directory before
launching, aborts on `[ADMIN] Policy file error` or `Ignoring --admin-policy`, and requires a positive
acknowledgement: the policy names a tool that does not exist (`glob_`), the runtime warns about it naming the
file and the ADMIN tier, and a turn without that stderr line is an environment failure, never an accepted
answer. The runtime reads `selectedType` from its settings before any environment variable and loads a system
settings file only from a root-owned path, so the method is written, selected and enforced, into the connection's
own home (the user tier; `applySettings`), and what outranks that is refused before launch: a workspace
`.gemini/settings.json` or an account's own settings selecting another method. A read seat's home (`<home>.read`)
also turns the ignore filtering off, which its read and search tools have no parameter for.
Gemini has no read-only workspace root, so a non-writing seat has no write or shell tools at all (no scratch
writes, no test runs); a writing seat's read-only roots (evidence, configured roots) are bind-mounted
read-only over themselves through bubblewrap for the turn, proved from inside the sandbox before launch (a
missing root or bubblewrap refuses the turn), because the runtime resolves relative paths, strips NULs and
follows links AFTER the policy matched the raw arguments, so no spelling rule can be the boundary; the policy
still names the roots (configured, resolved and relative spellings) and refuses every non-canonical spelling
(`..`, `.`, empty segments, NUL) so a refusal is explained, denies a root that CONTAINS the worktree or scratch
whole with only those areas allowed back, and denies the shell for that turn; `allowLiveCheckout` is refused for a
writing seat rather than approximated. The live `--fence` check passes only when each fenced capability was
attempted and refused per `diagnostics.toolCalls`; a turn that attempted nothing is inconclusive. It
exposes no effort control (`efforts: []`, an override is refused) and reports no cost, so its runs draw on the
unpriced allowance. `docs/model-providers.md` is the reference; the panel supervisor is still claude/codex only. `antigravity` is a fourth adapter
(`harness/antigravity.mjs`, the `agy` CLI under the service user's own Antigravity login: the same Gemini models on that login's plan,
with effort levels as part of the model id, no API key). Its sessions are discovered; each turn's CLI runs with `HOME` set to a home of its
own (the seat's `cli-homes/<seat>`), the login's token bound in read-only. Its permission rules are not a fence (reads are not confined; web
search, subagents and scheduled tasks have no rule), so a seat has tools only inside a proved fence and only by an allow-list the seat's home
carries: the agent the session runs as declares them and a `PreToolUse` gate denies every other call (`prepareHome`); a workspace's `.agents/`
directories are masked. A read seat reads files under its roots (no listing or search on agy 1.5.16), every other turn is tool-free, a seat
that writes source is refused, and a host without bubblewrap refuses the harness (`harnessRefusal`). It reports no cost. Both stream the
runtime's events (`--output-format stream-json --verbose` / `exec --json`) and report them through
`observe.onActivity`; the engine records them on `pendingInvocation.activity` as liveness evidence only.
Seat hygiene: new runs resolve with `fence: { hygiene: 1 }`; under it the child environment is an allow-list
(`childEnvironment()` in `harness/shared.mjs`: process basics plus the one provider's own variables, never
`DEVPANEL_*`), Claude workers run with `--setting-sources project`, strict empty MCP, a named tool list and
`acceptEdits` with explicit allow rules instead of the operator's `auto` mode, and Codex workers with
`--ignore-user-config --ignore-rules`; see `harness/README.md` "Seat hygiene".
New runs also resolve with `selection: 1` (materialized links carry their owner's `ls-files` selection,
`runtime/selection.mjs`; delivery projects the destination the same way and refuses `selection-rules-changed`)
and `namespace: 1`: Claude and Codex seats and coordinators run inside a bubblewrap allow-list namespace
(`harness/fence.mjs`: only the run's paths, the CLI's install and its config directory; proved before launch;
an unproved fence runs the turn as `namespace: 0`, recorded on the step). `DEVPANEL_FENCE=off` switches it off
(the test runner's default, since fake CLIs live outside any run). A host without bubblewrap (macOS) refuses seat
turns, tooling commands and local checks unless the install opted in with `DEVPANEL_UNFENCED=acknowledged`
(`install-on-osx.sh`; `runtime/confinement-policy.mjs`): then they run unfenced, recorded (`run.unfenced`, namespace 0,
`local-unconfined`, commands rendered unwrapped and labelled unconfined) and flagged in the panel; Gemini seats are
refused there (`docs/macos.md`: the macOS account and its proof checklist). Declared tooling mounts are bound only by a proved fence: any other turn with tools, in place included,
is refused naming the mount. Host Git calls on a run's worktree name the git
directory recorded at provisioning (`runtime/engine-git.mjs`), never the worktree's seat-writable `.git` entry.
Inside a proved fence a Claude seat's config directory is a per-run home (`runs/<id>/cli-homes/<seat>`, only the
credential file bound in; recorded as `session.home`). The triage step of Implementation and Plan and implement
is `access: read`: that coordinator turn reads the run's snapshot inside the fence (own session `p.readSession`),
records `triageResult.facts`, and stays tool-free when the fence cannot be proved.
New runs also resolve with `repository: 1` (0d): the worktree gets private Git directories under
`runs/<id>/git/` — `engine` (a depth-1 fetch of the pinned snapshot ref `refs/devpanel/base/<run>`, the recorded
`workspace.gitDir`, never mounted) and `worker` (named by the worktree's `.git`; objects borrowed read-only from the
engine; writable by the writer, read-only to other seats; no history). The source repository keeps no worktree
registration and is never mounted. A `commit`/`apply-to-source` candidate is verified in the engine directory and
published into the source by `runtime/publication.mjs`: transfer to a temporary ref, translation of the reviewed
delta onto the source base A (`workspace.sourceBase`; `identity` when the snapshot is A), one `update-ref --stdin`
transaction for `refs/devpanel/reviewed/<run>`, `refs/devpanel/candidates/<run>` and the branch, journaled in
`runs/<id>/publication.json`. Integration merges the translation and refuses a merge whose paths differ from it;
an untranslatable delta (materialized, excluded or symlinked-in-A paths) refuses `commit` delivery
(`integration-translation-failed`). Release removes the tree and `git/`; the refs stay.
`scratchDir` is exported to the process as `DEVPANEL_SCRATCH_DIR` and `TMPDIR`. Adapter ledgers
live in run metadata, never inside the worktree (they would change the fingerprint and ship with the patch).

Cancellation must actually kill the child and its descendants and await termination before reporting; the
engine releases the worktree on that report. The fake harness in `gui/test/fakes/` only races the signal.

## Invariants worth knowing before changing behaviour

- A playbook is resolved and snapshotted at run start; editing YAML or prompt templates never affects a run
  in flight. Turns render from the embedded prompt bytes in `resolved-playbook.json`.
- Requirement (policy: `required | optional | none`) and result (`passed | failed | not-run | unavailable`)
  are separate fields. A playbook may only strengthen a strategy's check requirement. `unavailable` under
  `required` blocks; it never downgrades. A smoke-tier result never satisfies closure: only the full drive does.
- Verification level (evidence) and `autoClose.minimumVerification` (authority) are separate. Default authority
  is `verified`; a playbook may opt into `review-only` with a written justification.
- An unparseable auditor result is a protocol failure with bounded repair, never a `changes-needed` finding.
- Substantial findings from plan review become `findings.plan`. The implementation audit must give each a
  disposition in `reviewResult.priorFindings`, exactly one per id; a `deferred` one stays outstanding (source
  `plan-review`) and makes `approved` a contradiction. A review under protocol repair contributes no approval.
  `closureConfirmation.residualRisks` is kept on `run.closure`.
- The effective closure authority is the resolved playbook's top-level `autoClose` only; `completion` no longer
  carries the strategy's own `autoClose`.
- Intents change prompts only, never shape. `runOptions.intent` may pick another intent of the same strategy; it
  is validated at resolution and snapshotted. The `analysis` strategy uses the `documentArtifact` contract, records
  no revision, delivers nothing (`delivery: none`) and closes review-only; the coordinator's confirmation need not
  name a revision when none exists.
- Roster `efforts: []` means "supports none" (fact); `efforts: null` means unknown. Unverified roster entries
  resolve for preview but are refused for live runs.
- A roster model is verified with real adapter calls for access and session resume: the bounded live
  session check (two short calls per model). Mark verified only after success; record failures honestly.
  Connectivity verification does not establish supervisor quality or untested effort levels. The report and
  its dated evidence belong to the installation that ran it: they go in its `host-config/roster/` copy of
  the entry (and `host-config/live-reports/`), never in the tracked catalogue. Whether such calls need the
  owner's approval each time is the installation's rule (`CLAUDE.local.md`).
- Round/budget exhaustion, disagreement and protocol blocking leave the issue *unresolved*; only the full
  closure checklist (same-revision approval, checks satisfied, no blocking findings, coordinator confirmation,
  delivery completed) closes it. Budgets are `maxSteps`, `wallClockMinutes`, `maxTokens` and `maxCostUsd`
  (known cost only: reported `used.costUsd`; roster estimates are apart in `used.estimatedCostUsd` / `costEstimatedSteps` and do not count toward it;
  steps neither reported nor estimated are counted in `used.costUnknownSteps`). `wallClockMinutes` does not count stops, waits
  for an operator, or waiting for checks with no seat turn running; a check beside a seat counts (`runtime/wall-clock.mjs`).
  Resume and Continue refuse less than the run's mean round left unless `acceptShortWallClock` (execution-contract.md "What the wall clock counts").
- Runs are autonomous (execution-contract.md "Asking the owner before any work starts"): triage records a required
  `autonomy.verdict` (`autonomous` | `needs-owner-input` with questions | `too-large` with a split); anything
  but autonomous ends the run after triage via `to: ask-owner` (`run.ownerInput`, result `needs-input`, no
  slot held), and `POST …/runs/:runId/owner-input` (`server/owner-input.mjs`) records the answer, writes it as
  an issue note and restarts the same configHash, or turns an accepted split into issues. Shipped review loops
  use `onExhausted: extend-if-converging` (one extra round only when findings shrank and none reopened; nobody is asked).
  `operatorRequest` needs a `category` (`live-checkout` | `owner-gate` | `authorization` |
  `requirement-conflict`) and a `recommendation`; technical choices go to handoff `assumptions`, listed in
  `result.md`. A seat's `ownerHolds` (`access` | `security` | `documented-promise`, with a reason) pause the run before
  implementation and before confirmation until the owner answers, whatever the coordinator wrote; one stated in plan review
  goes to the consult panel before the plan loop's next turn, end of rounds or budget block (`runtime/owner-holds.mjs`,
  `engine.settlePlanReviewHolds`, `run.ownerHolds`, execution-contract.md "Owner holds").
- Operator decisions are steps. A phase transition `to: await-input` (with a `question`), a loop
  `onExhausted: await-input`, or the coordinator's own `operatorRequest` on its `handoff` pauses the run
  (`status: paused`, `run.pause`); `engine.answer()` records the
  answer as a step with role `operator` and the run replays past it. An `operatorRequest` is how a run asks
  for work only the live checkout can take (`pause.request`, recorded once in `run.operatorRequests`): the
  supervisor cannot run it either — `pause.request.projectAction` names what a person could do — so it answers
  with what is actually true and opens an issue for the work. Requests are applied before any other coordinator effect on
  the same handoff, or a window decision would block the run or reset past the step that asked. A closed question (`pause.options`) accepts
  exactly one option, never prose. Every later step may name `decisions` in its context, read from the whole run so an evidence refresh or plan
  restart never drops an answer; a paused run's explanation names the answers it already holds. Operator steps spend
  no step budget.
- Runtime failures are classified (`runtime/failure.mjs`): `rate-limit`, `transient` and `output-limit` are retried after a
  bounded wait (`retryPolicy`, default 3 attempts, 30 s doubling, 10 min cap, provider retry-after honoured);
  `quota` records the model in the host-wide availability store (`issues/.availability.json`) and later starts
  naming it are refused until the recorded reset, and nothing is ever substituted for it automatically: the run fails with its work kept and is resumed once the model answers (the Model availability page at `/models`, `GET/POST/DELETE
  /api/availability[/:model]`, shows every roster model's record and lets an operator clear or hold one); `auth`, `environment`, `refusal` (a provider refusing the turn's content, quoted verbatim; a person resumes once or changes the seat) and `runtime` fail the run with
  `run.failure` on record. Nothing is retried silently: every attempt is in `run.failures`.
- Audit steps use strategy-owned templates (`audit-plan.md`, `audit-implementation.md`, `audit-draft.md`); the
  coordinator's handoff is context, never the whole prompt. The implementation auditor receives `revision.diff`,
  the candidate as a patch computed from the worktree. A substantial finding (blocking, or major/critical)
  without `criterion` and `location` is a contract violation and goes to protocol repair.
- A run's outcome never sets the issue's state. `run.outcome` is only the closure record; what a run achieved is
  derived by `runtime/run-result.mjs` (`reported`, a triage decision, `delivered`, `artifact-ready`, `staged`, `deployed`,
  `completed`, else `incomplete`) and is never "resolved". How a run stands is said to people by
  `runtime/run-explanation.mjs` (`explanation` on run list/detail and issue summaries: `headline`, `detail`, verbatim
  `cause`, `kept`, `next`, `unmet` with the coordinator's evidence, `tone`); it translates the record and decides nothing,
  and the issue page, Needs attention and summaries use it rather than showing reason codes. `issue.disposition` (resolved, partially-resolved, split,
  duplicate, declined, not-reproducible, superseded, not-resolved; `split`/`duplicate` name existing issues in
  `related`) is an explicit decision with evidence; `resolved` is refused while the named run left residual risks
  unaccepted (stated up front as `unacceptedRisks` on the issue and the run explanation; `acceptRisks` on the disposition accepts them in the same write of `issue.json`, `runtime/residual-risks.mjs`). Follow-up issues come from unaccepted risks and never absorb the original defect. The supervisor
  needs a disposition before it may archive, and has `finish` to end an activation without cancelling runs.
  `reset` (New session) archives the chat, native session and any pending operation to `state.<ts>.json` and starts
  clean; it is refused while live and is the way out of `recovery-required`. It begins fresh session limits
  (calls, starts, per-issue counters, failed-launch guards), adds the old usage to `history`, retains ownership
  of anything still open (live, paused, unreconciled), and retires settled runs and finished launches into the
  archive rather than the new session. State version 2 (`startBudgetVersion`) migrates version-1 lifetime
  counters into `history` and reads the session's own usage back from its launch records.
- Archiving packs the issue out of its project folder (`server/issue-bundle.mjs`): into
  `issues/.archive/<project>/<id>.tar.gz`, beside `<id>.json` (the issue as lists describe it, run summaries, every
  run's result text) and `<id>.runs.json` (run records for the overview's history). A run worktree is saved as
  `runs/<id>/artifacts/worktree-at-archive.patch` against its base, handed back to git and left out; any worktree
  that cannot be saved stays in the bundle, and a save failure leaves the issue unpacked. The bundle is verified
  (every packed file listed) before the folder is removed. A packed issue reads through `getIssue`/`listIssues`
  (`packed: true`, `archive.results`), refuses changes with 409, and its runs cannot be resumed. Restore unpacks it
  (runs marked `workspace.state: removed`); delete removes the bundle. Deleting is only offered for archived issues.
  Pack, restore and delete hold, for the whole operation, the project's admission lock, the id's bundle lock and,
  for a folder, its `.run.lock`, `.step-alloc.lock` and the moves lock (`server/issue-locks.mjs`); a packed restore
  takes the run and step locks in the extracted tree before publishing it and holds the moves lock only for the
  publishing rename and the removal of the bundle files; step, note, file and issue.json writes take the step
  lock, never with mkdir; either side refused is 409 `ISSUE_BUSY` (retryable), a folder gone meanwhile `ISSUE_MOVED`.
  `tools/pack-archived.mjs` packs issues archived before this existed. An id names one issue: packing refuses to
  replace a bundle and restore a folder, each with a 409 naming both, a bundle is published with `link()` and a restore
  publishes by one rename onto a path that does not exist (no reservation); every generated id walks past an archived one (`-2`, `-3`; `publishFindings`
  reuses its own). A folder beside a bundle of one id, from before this, reads as the folder with `archivedTwin` on it
  and can be neither archived nor restored until someone decides. A report's `repeats` (a fingerprint match) and
  `repeatLookup` (not known yet, rerun on read, kept in `<id>.repeat-lookup.json`) are `server/report-identity.mjs`. A fault report whose
  fingerprint an open issue states opens nothing: it is recorded on that issue (`occurrences`, bounded) and answered 409, or 503
  when the match cannot be read or is busy (`server/report-occurrences.mjs`, gui/README.md).

## Front-end conventions (`gui/src/`)

- `socket.js` owns the single socket and one reactive `connection` object; components only read from it.
  To add a live widget, emit a server event, store it there, read it from a component.
- Views must have a single root element (`<Transition mode="out-in">` wraps the outlet; two roots fail
  silently). Page actions teleport into `#appbar-actions` in App.vue.
- `/projects/:project` and `/projects/:project/:id` are sibling routes; the drawer sets `:active` from
  `route.params.project`. Vuetify 4: clickable rows use `:row-props`, not `@click:row`.
- Markdown is rendered to a fixed set of Vue nodes with HTML disabled; nothing ever inserts rendered HTML
  strings. Icons are registered in `plugins/icons.js`.
- The operator token lives in sessionStorage only, never in a URL.
- The person is the reverse proxy's basic-auth login when there is one (`src/identity.js`, `GET /api/whoami`,
  `server/proxy-user.mjs` overrides every body `actor`); only without it do "Your name" fields appear. A login
  verified against the proxy's users directory (`DEVPANEL_USERS_DIR` or the host settings' `proxyLogin`) admits
  API and socket without the token (`auth.mjs`), only from the panel's own pages: a cross-site
  request or handshake on that login is refused (`server/same-site.mjs`, Sec-Fetch-Site / Origin vs Host).
- `POST /api/report/:project` (`server/report.mjs`) is the one tokenless route: a private-network peer that did not
  come through the proxy and is not the panel itself may open an issue, nothing more. A reporter key
  (`server/reporters.mjs`, `tools/reporter.mjs`) makes it trust `fault` or `request`, else `anonymous`; `issue.report.trust`
  bounds what the top-level supervisor may start (none / triage+analysis / any), never an operator.

## Security-sensitive rules the server enforces

Filenames with separators, `..`, control chars or a leading dot are rejected, not repaired. Only `http`,
`https`, `file:` and filesystem paths are accepted as references. Uploads are capped
(`DEVPANEL_MAX_FILE_BYTES`, 25 MB). `cert/`, `*.key`, `.devpanel-token`, `logs/`, `issues/` (including `issues/.supervisor/`),
`host-config/` and `CLAUDE.local.md` are git-ignored and must stay that way. No tracked file names an installation:
`npm run publish:check` greps the tree for the installation's own denylist (`host-config/publish-denylist.txt`).
