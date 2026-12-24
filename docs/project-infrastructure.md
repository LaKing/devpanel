# Project infrastructure and staging test drives

The current tactical playbook model is documented in [Tactical playbooks](tactical-playbooks.md). It supersedes the legacy catalogue and single-auditor workflow described below for new runs.

Configure infrastructure in `projects/<project-id>.yaml` in the devpanel configuration
root, or in the installation's own `host-config/projects/` ([Host configuration](host-config.md));
the host-config file wins when both exist. `DEVPANEL_CONFIG_ROOT` selects an alternate root. The project page displays
the configuration and offers bounded status/log/file inspection. Configuration is
edited as YAML, reviewed, then used by subsequent runs; it is not inferred from a
hostname, deployment script or generated documentation.

For a configured Boilerplate application, the schema requires one staging
environment, at least one deployment environment, orientation instructions and
a test-drive command list. Add any number of deployment environments to the
array. Environment ids must be unique. Staging must use a different host reference
from every deployment environment. Operators must ensure different SSH aliases
also represent different containers; devpanel cannot prove that offline.

[`examples/host-config/projects/example-project.yaml`](../examples/host-config/projects/example-project.yaml)
is an example. A project file declares infrastructure only: it does not authorize merging into a source repository. Existing optional
`sourceRepository` and `integrationBranch` settings must still be supplied together.

## Configuration fields

| Field | Meaning |
| --- | --- |
| `infrastructure.kind` | `boilerplate` |
| `workspace.reconcile` | `{<path or glob>: append \| prepend \| {rule, inert}}`: how a delivery refused for drift merges onto the source. See "Reconcile policy: inert paths" below. |
| `workspace.generatedFiles` | `[{under, marker, reason}]`: untracked, git-ignored, marked files a tool regenerates in the worktree, left out of revision, review patch and delivery. Git-worktree runs only. See "Generated files" below. |
| `orientation` | Source ownership, application/framework composition, documentation entry points, access instructions and operating conventions. No credentials. |
| `staging` | Environment used by automatic candidate checks. |
| `deployments` | One or more environments available for inspection, never selected by the automatic test-drive runner. |
| Environment `id`, `description`, `notes`, `url` | Identity and operator guidance. Only `id` is mandatory among these. |
| Environment `ssh.hostRef` | `ssh-config:<destination>` (including `user@host`), `env:<variable>`, or `file:<reference-file>`. |
| Environment `ssh.userRef` | Optional `env:` or `file:` reference containing the SSH username. |
| Environment `ssh.identityRef` | `agent:` for normal SSH agent/config authentication, `file:<private-key-path>`, or `env:<variable-containing-key-path>`. Key contents are never inserted into model prompts. |
| Environment `ssh.workdir` | Existing writable remote parent for temporary candidate directories. Use a short absolute path; Unix socket path limits apply to Boilerplate instances. |
| Environment `projectRoot` | Existing instance root, for orientation and diagnostics. The test drive does not replace it. |
| Environment `files` | Named, explicitly permitted diagnostic files with absolute paths, e.g. `application-log: /opt/app.example/runtime/log/current/project.log`. Do not register secret files. |
| Environment `statusCommand` | Optional trusted operator-authored diagnostic shell command. Callers cannot supply replacement shell text. |
| `testDrive.requirement` | `required` by default, or `optional`. This can strengthen but never weaken the playbook's requirement. |
| `testDrive.commands` | Ordered `{id, run, timeoutSeconds, required}` commands run in the verified candidate on staging. At least one must be required. |
| `testDrive.finallyCommands` | Optional ordered log collection and process cleanup. Attempted even on command failure or cancellation, each with its own timeout. Command ids must be unique across both lists. |
| `testDrive.timing` | `approved` (default): a revision is test-driven only after every reviewer approved it, so the ~20 minute drive is not spent on revisions sent back anyway. `every-revision`: each revision, beside its reviews. |
| `testDrive.tiers` | `{smoke: [ids], continueSmoke, keepSeconds, targeted}`: the smoke tier runs on every revision beside the reviews, the full drive once on the approved revision, continuing the smoke's running instance (`continueSmoke: false` opts out; `keepSeconds` is how long it waits); `targeted` runs named selftests instead of the smoke on a repair revision; only the full drive counts for closure. See "Tiers" and "The targeted tier" below. |
| `testDrive.baselineCache` | `{stagingFiles, environment, maxEntries, maxAgeDays}`: reuse each tier's base drive across runs on an exact key. See "Baseline cache" below. |
| `testDrive.retryFailed` | How often a failed drive runs again on the same revision before the failure counts (default 1, 0 to 3). A pass after a failure is recorded as `flaky`. A passing drive gated only by new selftest failures runs once more too (when this is at least 1). Neither runs when an earlier revision of the run already reproduced the failure (execution-contract.md). On the modules tier a drive whose tests ran and failed is never driven again; the allowance covers only its infrastructural failures (lint, load, restart, ready, a timeout, ssh). |
| `testDrive.notes` | Prerequisites, intended coverage, fixture choices, and limitations. |
| `testDrive.commands[].kind` | `candidate` or `privileged` (0e; every command or none). See "Confined test drives" below. |
| `testDrive.confinement` | `{user, home, readOnly, writable}` for `kind: candidate` commands: the unit user (else the host settings' `testDrive.confinement.user`; there is no built-in account, and a candidate command without one is refused), its home (else the host settings' `testDrive.confinement.home`; an empty tmpfs inside the fence), and the toolchain paths bound back (`~/.nvm` and the npm seed read-only; no shared writable cache, audit I7). Never secrets. |
| `testDrive.compareBaseline` | `true` runs the same commands once per run on the run's base commit (`checks/base-<key>/`), beside the first candidate check and reused by later revisions and refreshes with the same target. Each candidate check then carries `baselineComparison`: per command, the stdout lines only the candidate printed (`added`) and only the base printed (`removed`), with check-directory names normalised, plus a changed pass/fail. Reviewers see it in `checks.latest`, so a failure is "pre-existing" only if the base printed it too. Commands that print one line per finding (failing test, file with warnings) make this exact. Off by default: it doubles the first check's load on the target. Without it the base is still captured once a candidate check fails, and closure treats failures identical on the base as baseline-known (execution-contract.md "Inherited check failures"). Every command's full stdout is kept as `<id>.stdout` beside its log; the record keeps the first 2000 characters of stdout and the last 1000 of stderr, plus `results`: every PASS/FAIL/SKIP/ok/not ok/check-mark and "N passed" line of the whole output (at most 200), so a non-gating selftest collector's verdicts reach the auditor and the confirm step without reading the log (checks.mjs `resultLines`). |
| `testDrive.commands[].needs` | Earlier command ids this command depends on; a `join` implies its service. After a required command fails, a command still runs if it declares `needs` (`[]`: independent) and every need passed; otherwise it is skipped (`result.skipped`). A skipped required command leaves the outcome unknown, so no failure counts as inherited. Declare it on checks that only need the application ready, so one inherited failure does not hide the rest. Not allowed on `finallyCommands`. |

### Confined test drives

A test drive whose commands all declare a `kind` is confined by the engine,
not by the command text (step 0e of the seat-access fence):

- `kind: candidate` — the whole `run` text executes in its own transient
  systemd unit as `confinement.user`, with `NoNewPrivileges`, inside a
  bubblewrap allow-list: read-only `/usr`, `/etc` and `/sys`, a private `/tmp`, the
  empty home with only the declared paths, and the candidate directory.
  The staging instance, `/root`, other `/srv` entries and the SSH account's
  keys are absent. Options: `network: true` keeps the host network (dependency
  installation; otherwise `PrivateNetwork`); `service: true` starts it and
  returns (the application), `lifetimeSeconds` bounds it, `startedMarker` says
  when it counts as started (below); `join: <service id>`
  enters that running service's own user and mount namespaces (with
  `nsenter`, targeting the pid the launcher reads from systemd, never one the
  candidate wrote) and its private network (`JoinsNamespaceOf`), so readiness
  probes and CLI selftests see exactly the application's fenced view and can
  inspect its processes and sockets; `unprivilegedPorts: true`
  lets it bind ports below 1024 inside its own namespace.
- Pid namespace: a candidate command gets a private pid namespace, so it cannot
  see or signal processes outside its own test drive (the staging instance, the
  operator's shells, a concurrent check). The launcher picks the way per launch,
  as the SSH account: bubblewrap's `--unshare-pid` where the unit user can mount
  `/proc` in a new pid namespace; else, when the SSH account is root,
  `PrivatePIDs=` on the unit (systemd 257+). The second is what systemd-nspawn
  containers need: the container's `/proc` is overmounted (kmsg, boot_id, a
  read-only `sys`), so the kernel refuses an unprivileged fresh proc mount in a
  new pid namespace ("mount too revealing"), while the service manager, as
  container root, can create the namespace and its `/proc` and bubblewrap runs
  inside it. Either way pid 1 inside is bubblewrap, which the probe requires.
  A `join:` command enters that pid namespace as well: as the unit user through
  the service's user namespace, or, since a `PrivatePIDs=` namespace is owned by
  the initial user namespace, as root followed by a setuid to the unit user
  inside. Where neither way works the fence runs without a pid namespace, says
  so on stderr, and the probe labels the check `remote-unconfined`
  (`HOST-PIDS-VISIBLE`). `gui/tools/pidns-probe.sh` and `pidns-join-probe.sh`
  prove which way a host supports (run as root on the staging host).
- `kind: privileged` — runs as the SSH account with the candidate and control
  directories masked by empty read-only mounts: it can read the journal and
  manage units by name, but cannot read or execute candidate files.

systemd expands `$` in a unit's command line; the engine escapes the run text,
so it reaches `/bin/sh` exactly as written (`$$` is the shell's pid).
Every command gets `DEVPANEL_CANDIDATE_DIR`, `DEVPANEL_RUN_ID` (the run; see
"One application snapshot per run") and `DEVPANEL_UNIT_<ID>` for each
candidate command's unit (e.g. `journalctl -u "$DEVPANEL_UNIT_START"`). When the
SSH account is root, the verified candidate is handed to the unit user after
its arrival listing. The engine's launch bookkeeping lives in
`<candidate>.control`, beside the candidate and owned by the SSH account. The
engine stops every unit after the commands; service units only after the
finalizers, which may still need the application. No stop command is needed.

Before the target's commands, the engine runs two probes: a candidate command
that must find `/root`, other `/srv` entries, the home's `.ssh`, the
environment's `projectRoot` and the control directory absent and `/usr`
read-only, and a privileged one that must find the candidate directory empty.
A drive of privileged commands only runs as the SSH account: it needs no unit
user, the candidate is not handed over, and only the privileged probe runs. A
drive with a candidate command and no unit user (neither the project's
`testDrive.confinement` nor the host settings') is refused before anything is sent.
A `confinement.readOnly`/`writable` path declared INSIDE one of those (for
example an application cache under `projectRoot`, such as
`runtime/cache/devpanel-application`) is expected: that canary may then hold
only the bind and the empty directories leading to it, and anything else
visible in it still fails the probe. A declared path that is a canary or
contains one, or that is not spelled canonically (`.`, `..`, empty segments),
fails it. The check result records `confinement.level`: `remote-enforced` when both
pass, otherwise `remote-unconfined` with the reason — the checks still run
(label, don't refuse). A target without kinds is `remote-unconfined`. Local
check targets run inside the seat fence (`local-enforced`, or
`local-unconfined` when it cannot be proved or `DEVPANEL_FENCE=off`), with
`confinement.readOnly`/`writable` bound for their toolchain. On a host without
the fence (macOS) they are `local-refused` and do not run, unless the install
opted in to unfenced operation (`DEVPANEL_UNFENCED=acknowledged`,
`install-on-osx.sh`): then `local-unconfined`, with that reason
(`runtime/confinement-policy.mjs`).

### When a service counts as started

`service: true` returns once systemd has the unit up, which says nothing about
what the service has written yet. A readiness command that reads a file the
service writes can run first and fail for that reason alone. The rule for that:
**a service command that declares `startedMarker` counts as started only when its
unit is active and the marker file exists.** The start command itself waits, so
readiness and every later command run after that point.

```yaml
- id: start
  kind: candidate
  service: true
  startedMarker: .devpanel-service-pid   # relative to the candidate directory
  startedTimeoutSeconds: 120             # the bound, from when the unit is up; 120 is the default
  run: echo $$ > .devpanel-service-pid; exec node app.mjs
```

What a project must declare or do to be covered:

- Declare `startedMarker` on the `service: true` command and have the service
  write that file, as a regular file (a link does not count), inside the candidate
  directory. The engine reads it from outside the fence, as the SSH account, at the
  same path.
- Keep the marker out of the candidate's own files: one that exists before the
  start fails it, because it could not show the service wrote it.
- A service without `startedMarker` is not covered and behaves as before: it counts
  as started once its unit is up, so its readiness must tolerate the wait itself.

When the bound passes without the marker, or the unit ends first, the **start
command fails**: its exit is 1, and the last line of its record's `stderr` and of
its log's stderr is `devpanel-started: service <id> did not start: …`, naming the
marker, the bound and the unit's state. Readiness is not run against it: it is
recorded in `result.skipped`, under the ordinary rule for commands after a failed
required one (`needs start, which failed` when it declares `needs`). The failure
counts like any failed check, so `retryFailed` applies.

The bound is its own: `timeoutSeconds` covers the launch, and the engine lets the
start command run for `timeoutSeconds`, the bound and 60 s more, so a short
`timeoutSeconds` cannot end the wait before the command says why. A launch that
stalls past all of that is an ordinary timeout (`timedOut`), with no marker named.

A `required: false` service that fails this rule fails nothing by itself, but what
declares it, through `needs` or `join`, is skipped rather than run against a service
that never started. If such a skipped command is required, the drive fails. A
command that declares neither still runs, so declare the dependency.

A full drive that continues a smoke's instance does not wait again. The smoke's
start passed under this rule, its record is carried, and the claim proves the
service is that same start (`InvocationID`). A start the smoke did not run is run by
the full drive, under the same rule.

### Tiers: a smoke beside the reviews, the full drive after approval

`testDrive.tiers.smoke` names the commands (and finalizers) that tell whether a
revision stages, installs, lints, boots and answers: for example
refresh-npm-seed, prepare, lint, start, readiness and the log collectors.
The smoke tier runs on **every** recorded revision beside
its reviews; a failure (after `retryFailed`) sends the author another round
through the ordinary failed-check path, and a revision whose smoke failed gets no
full drive, unless it is the last allowed round's and its audit holds an
`awaitsCheck` finding (execution-contract.md). The **full** tier is the whole target: it runs once, on the
revision every reviewer approved, as `timing: approved` does, and it is the only
result closure, the closure confirmation and refresh-checks count — a passing
smoke never stands in for it. Every command a smoke command `needs` or `join`s
must be in the smoke tier; `tiers` with `timing: every-revision` is refused.
Each tier has its own base drive (`compareBaseline`), so the first smoke never
waits for a full base drive. Check records and events carry `tier`.

The full drive does not repeat the smoke. When the smoke passed and its service
is proved still running and unchanged, the full drive **continues that instance**:
it executes only the target's commands the smoke did not run, in declared order,
then every finalizer, and records `continuedFrom`. The smoke's instance waits up to
`tiers.keepSeconds` (default 1800, 60 to 7200; its services get that much longer a
life), removed by a timer on the staging host if the panel never comes back. Any
failed proof runs from scratch and records why in `continuation`. It is still the
full drive: closure and the baseline comparison treat it like any other, and a
failed one retries from scratch. execution-contract.md has the proofs and reasons.

**Limitation.** A command declared before a smoke service (say `lint` between
`prepare` and `start`, with `lint` outside the smoke) runs after the service started,
so the service never sees its effect. That is harmless for a command that only reads
the candidate. If the service depends on it at boot (fixtures it loads at start), or
it needs the service down (a migration holding the data directory), the later
commands test a service the declared order would not have produced, and a false pass
counts as a full result. Validation cannot tell, so `npm run preview` warns and the
record names it (`declaredBeforeServices`). For such a target, declare the command
later or set `tiers.continueSmoke: false`, which is also the choice when a smoke
finalizer changes application data: a smoke's finalizers run before the commands that
continue.

The smoke and full tiers are the **full verification** of a project: the full verification cycle and
the Deployment playbook (tactical-playbooks.md "Full verification cycles": a cycle run
drives the full tier on its released snapshot and compares it with the previous green
cycle; `infrastructure.staging.fullVerification: instances` records a project as verified
through its instances instead). The coding playbooks (Implementation, Plan and implement,
Prompt) do not run them per revision on a Boilerplate project; they run the modules
tier below, and no `timing: approved` full drive runs there.

### The modules tier: lint, load, the affected modules' selftests

On every project with `infrastructure` (a Boilerplate project) the check of every
playbook that records revisions is the **modules tier** (`testDrive.modules`), run on each
recorded revision beside its reviews, or with `timing: approved` only when the round's
reviews all approve or every substantial finding awaits the drive ("When the tier drives" below). One drive does, in this order:

1. **lint**: the project's lint command over the revision's changed `.mjs`/`.vue` files
   (added or modified against the base), each passed as one quoted argument; left out,
   and recorded so, when there are none;
2. **load**, **restart**, **ready**: the candidate loaded into the project's stage
   instance by the declared load command (it runs in the drive's archived candidate
   directory), the instance restarted, and readiness awaited. With a stage instance
   per run ("A stage instance per run" below) the run's first drive creates and
   starts its own instance here instead;
3. **test**: the framework's `selftest` CLI once per affected module, with that module as
   its filter, then once per core directory; and **browser** once per affected module
   when the project declares how. A test or browser command that fails on its own exit
   does not stop the ones after it, so one drive reports every failing module; a
   timeout, a signal or an unreachable host stops the rest. Filters whose command
   failed in the run's previous drive run first;
4. the **finallyCommands** (log and selftest report collection). Result, per-command logs
   and the selftest report are recorded as for any drive, with `tier: modules`.

```yaml
testDrive:
  modules:
    collections: ['@*', '*-modules']   # top-level directories that are collections
    timing: approved                   # optional: drive when every reviewer approved or every substantial finding awaits the drive; default every-revision
    rootFilter: core                   # the filter a repository-root change gets; default '.'
    lint:    { id: lint, run: 'node_modules/.bin/eslint --no-warn-ignored {{files}}' }
    load:    { id: load, run: '<projectRoot>/quick-deploy.sh --from "$PWD"' }
    restart: { id: restart, run: 'systemctl restart project.service' }
    ready:   { id: ready, run: '...bounded wait...' }
    test:    { id: module-selftest, run: '<projectRoot>/runtime/processes/cli/<starter>.<thread> selftest {{filter}}' }
    browser: { id: module-browser, run: '... {{filter}}' }   # optional
    finallyCommands: [ ... ]
```

**When the tier drives.** `timing` in `testDrive.modules` says what a review round waits
for. `every-revision` (the default, also when the key is absent) drives each recorded
revision while its reviews run; a round is decided once both are recorded, so a
round whose reviewers reject the revision still waits for its drive. `approved` decides
the drive on the findings the reviews hold when the engine decides whether to launch it:
only when every occupied reviewer approved, or every substantial finding is marked
`awaitsCheck`. A round whose reviews hold a substantial finding of their own waits for
nothing and the author's next turn begins at once. A drive started for an
all-`awaitsCheck` round approves nothing: the re-review with its result may still reject
the revision. In the last allowed round, only a final round with mixed findings (an ordinary blocker and at least one finding that awaits the drive) records `driveNotRun.reason: rejected-round`; a final round with only ordinary blockers starts no drive and records no `driveNotRun`. The approved revision's drive gates the round (a failure returns the
author) and is what closure reads. Module locks are still taken with each revision
before its review. That holds on the undisturbed path: a recovered run (an integrity
quarantine restored, a restart) drives its restored candidate as before, so a rejected
revision may be driven once more; that drive approves nothing, and a recorded blocker or
a failed drive is never discarded. It needs a strategy the gate can serve, which every bundled coding
playbook is (rules R0–R7, docs/execution-contract.md "Modules timing approved");
`npm run config:check -- --project <id>` prints `modules timing=<value>` for each
playbook the tier checks, and preview, readiness and the start dialog show it
(`modulesTiming`).

**One command for all filters.** A `test` (or `browser`) template that holds
`{{filters}}` in place of `{{filter}}` runs once per drive (id `<id>-1`) and receives
every filter as an argument of its own, each shell-quoted: modules first, then core
directories, with what failed in the previous drive leading. Use it when the project's
script can test several filters in one pass over the instance:

```yaml
    test: { id: module-selftest, run: '<script> <fixed words> {{filters}}', report: selftest, timeoutSeconds: 600, timeoutSecondsPerFilter: 600 }
```

The template rules are those of `{{filter}}` (a literally named program, plain words,
the placeholder a word of its own, exactly once; never both placeholders). The
command's `timeoutSeconds` then covers all filters; `timeoutSecondsPerFilter: <n>` beside
it adds n seconds per filter the command receives, so the bound grows with the number
of affected modules (900 + n per filter when `timeoutSeconds` is left out). Its exit cannot say which module failed, so
the engine reads the failed modules off the selftest report the command prints (a
`module` beside a failed test, else the first segment of the test's name), which is
one more reason to declare `report: selftest` on it. A drive with nothing affected
runs no test command in either form: it tested nothing, its gate is inconclusive and
says so (`testedNothing`), and preview and readiness warn of it before a start when
the issue's newest recorded change set or expected paths give no filter
(`modulesCoverage`, docs/top-level-supervisor.md "Readiness").

`examples/host-config/projects/example-project.yaml` shows a whole declaration and how
its commands are composed from `quick-deploy.sh`, the starter and the `selftest` CLI where
the framework has no script.

**What a revision affects.** A module is `<collection>/<module>/`, where a collection is
a declared top-level directory. The affected modules are the issue's triage list
(`sizing.affectedModules`) ∪ the modules of the revision's changed paths. A changed path
outside every module is **core**: its directory gets a test run with the directory as the
filter, and a repository-root path gets `rootFilter` (default `.`), so the framework's own
selftests of the touched directories run. A changed module the triage did not list is
recorded as `affectedModules.unlisted` and told to the auditor; a listed module the tree
does not hold is `notInTree` and still tested. Nothing about the affected modules ever
refuses a drive: the templates take `{{files}}`/`{{filter}}` as a word of their own (the
targeted tier's rules), so whatever bytes a path holds it reaches the program as one
argument; a filter a program might still read as an option (a leading `-`) is listed in
`modules.unusualFilters` and runs anyway.

**Checksums.** For the base (`run.modules.base`) and for every revision, each module's
sha256 over its files' path, mode and content hash, read off the fingerprint's entries
and so under its rule and excludes. A revision carries
`modules: { changed, checksums }`; `changed` is the modules whose checksum differs from
the base's. The issue page shows the latest revision's changed modules.

**Comparing failed tests.** A project with `modules.targeted.test` can
reproduce a main drive's failures on the candidate and its saved base. See
[the execution contract](execution-contract.md#the-modules-tier) for the
evidence required to pass the gate. The full-tier cache remains separate.
A repair selection can include related failures from the last three module
drives of this run when the required tests leave room.

**Working-tree inputs.** Supervisor readiness includes the tracked change count
and up to twenty untracked paths under `observed.workingTree`. Set
`workspace.allowUntracked: false` in a project or playbook to refuse untracked
inputs before paying for probes and again during snapshot creation. Excluded
paths and tooling mounts are outside the selection. The default permits
untracked inputs. Use `workspace.base: head` for the committed base.

For ongoing work in one directory, a project with an isolated working-tree
base may declare `workspace.codingHeadTrees` as a list of `{path, tree}`
entries. Obtain `tree` with `git rev-parse HEAD:modules/example` for
`path: modules/example`. This preserves that exact committed directory
as read-only input for coding runs while the live directory can change.
Use nonoverlapping paths containing regular files, clear of tooling mounts.
Committing any change to the directory expires the entry automatically.
The launch preview warns about expired paths. Check for remaining local
edits before the next coding run, especially after a partial commit.
Remove expired entries from the configuration when retiring the exception.

Set `testDrive.modules.verifyDependencyClosure: true` on projects with a
pool reader that reports dependencies and content identities to require
matching evidence for transitive inputs before reusing a test result.
Older records without this evidence get one fresh drive. A missing reader
forces fresh tests on every drive while the option is enabled.

On a stage shared with deployment tools outside the panel, set
`testDrive.modules.instance.baseIdentity` to a read-only shell command on the
instance host. Have it print a stable identifier for both the running base
service and the installed release. The reader runs outside the candidate,
before and after module and targeted drives, with a ten-second timeout. Keep
its output under 4 KiB and free of timestamps that change on every call.
Only a digest is recorded. An empty reading or a command failure makes the
drive unavailable. A live instance tied to an earlier base is replaced.
With dependency verification enabled a base change also forces fresh tests.
The panel's own installation of changed dependency manifests follows the
separate synchronization protocol and cannot prove an inherited failure.

**One candidate per host, in base-instance mode.** Without `modules.instance` the tier's
commands name one fixed instance: the candidate is loaded into it and it stays running with
the last candidate. A modules drive therefore holds its staging host whole ("How many drives
a host runs"). With `modules.instance` each run has an instance of its own and drives of
different runs overlap ("A stage instance per run"). A project with `infrastructure` but no `testDrive.modules`
gets each revision's check recorded `unavailable`, saying why, and no drive; under a
required check closure blocks until the project declares one (`npm run config:check` warns).
The tier carries no `tiers`, `compareBaseline`, `baselineCache` or `timing: approved`;
every command is required and none is a service. The test slot or a finalizer must declare
`report: selftest`: a passing drive whose report names a failed test, cannot be read, or was
not shown at all gates failed. Test and browser commands are numbered `<id>-<n>`, so no
declared id may take that form.

### A stage instance per run

A tier that declares `modules.instance` runs on an instance of the run's own instead of
one fixed instance, so the installed stage instance stays with the people who use it and
runs do not queue for it. The stage host's own tooling makes the instances; the project
file says how to call it, and the engine decides when.

```yaml
testDrive:
  modules:
    lint:    { id: lint, run: '<script> {{instance}} {{files}}' }
    load:    { id: load, run: '<script> {{instance}}' }
    restart: { id: restart, run: '<script> {{instance}}' }
    ready:   { id: ready, run: '<tool> ready {{instanceName}} --wait 300' }
    test:    { id: module-selftest, run: '<script> {{instance}} {{filters}}', report: selftest }
    instance:
      root: /var/lib/stage-instances           # {{instance}} is <root>/<name>
      max: 4                                # the stage's own cap, when below the host setting
      create:  { run: '<tool> create {{instanceName}} "$PWD"', unavailableExitCodes: [3], unavailableReason: '...' }
      start:   { run: '<tool> start {{instanceName}}', busyExitCodes: [4, 5], busyRetrySeconds: 30, staleExitCodes: [6] }
      destroy: { run: '<tool> destroy {{instanceName}}' }
      syncDependencies:                     # optional, "A run that changes dependencies" below
        run: '<script> {{instanceName}} {{changed}}'
        unavailableExitCodes: [3, 7]
        revert: { run: '<tool> sync-deps --revert --owner {{instanceName}}' }
      gc:      { run: '<tool> gc' }           # optional
```

**The name.** `{{instanceName}}` is derived from the run id alone: `dp-<run id>` in lower
case when that is 1 to 40 characters of `a-z`, `0-9` and `-`, else `dp-r-<hash>`; a hook
subscriber's drive of another project gets `dp-s-<hash>` of the run and that project. The
stage's own listing therefore shows which run an instance belongs to, and a run always
finds the instance an earlier process of it left. `{{instance}}` is `<root>/<name>`. Both
are plain words, so they may stand in the lint and test templates; every command of the
tier must name the instance, and without `instance` neither placeholder is accepted.

**Lifecycle.**

| When | What the engine runs |
|---|---|
| the run's first modules drive | `create` (in the drive's candidate directory), lint, `start`, `ready`, the tests. No load and no restart: the instance is made from the candidate |
| each later drive of the run (a new revision, a retry, a diagnostic drive, a reconciled candidate) | lint, `load`, `restart`, `ready`, the tests, as in base-instance mode, on the same instance |
| `create` refuses the candidate's manifests while another run's sync stands on the host | a wait for that sync's revert (`foreign-dependency-sync`), then `create` again |
| `create` refuses the candidate's manifests and the revision changed one (with `syncDependencies`) | `syncDependencies`, then `create` again |
| a drive that ran `syncDependencies` ends (passed, failed, cut short, cancelled) | `destroy`, then `syncDependencies.revert` (`dependency-revert`): the stage is back on its deployed set before another run creates an instance |
| a later drive whose revision's changed manifests are not the ones the instance was made with (with `syncDependencies`) | `destroy`, then a first drive |
| a later drive after another run's sync or revert on the host (since this instance's last drive began) | `destroy` (`stage-dependencies-replaced`), then a first drive |
| `start` answers a stale exit | `destroy`, `create`, `start` again, once in that drive |
| a drive that leaves the instance in doubt (a failed, cut or skipped create, start, load, restart or ready) | `destroy` at once; the next drive, a retry included, is a first drive again |
| the run ends (completed, blocked, failed, cancelled, service shutdown) or is deleted | `destroy`; then `syncDependencies.revert` for a sync of the run still standing (its drive's revert failed, or the drive was cut short) |
| the run pauses | `destroy`, and the revert of a sync still standing; the first drive after the resume creates a new instance and syncs again |
| the panel starts | `destroy` for every instance whose owning process is proved dead, `syncDependencies.revert` for every sync whose run is no longer driving or whose owner died, then `gc` once per staging host |

A paused run gives its instance back because an idle instance holds gigabytes of the host
and one of its few slots for a wait nobody can bound, while a new one costs a few minutes
and is made from the revision the run then checks. `destroy` is run by the engine outside
any drive, only while the instance's root exists, with a bound of its own
(`timeoutSeconds`, default 300). The candidate directory of a drive is removed after the
drive as always; the instance holds its own copy.

**Exits that are not failures.**

- `create.unavailableExitCodes` (the stage tooling's "this candidate's dependency manifests
  are not the stage's"): with `syncDependencies` and a revision that changed a manifest, the
  sync below runs and `create` is asked again. Otherwise the check is `unavailable`, with
  `unavailableReason` and what the command printed, on `result.error`. Nothing is tested on
  the base instance or anywhere else in its place. As for any `unavailable` result there is
  no retry and no author round; under `required` closure is unmet.
- `start.busyExitCodes` (the stage runs its cap of instances, people's included, or a
  deployment or a dependency sync holds it): the command is asked again every
  `busyRetrySeconds` (20) until it answers otherwise. It is a wait, recorded on the command
  (`attempts`, `busyWaitMs`) and, like a wait for a slot, not charged to the wall clock while
  no seat turn runs.
- `start.staleExitCodes` (the stage's dependencies were replaced after the instance was
  created): the engine destroys the instance, creates it again from the same candidate and
  starts that, once per drive; nothing fails and no retry is spent.
- `create.reportsUnavailable` and `syncDependencies.reportsUnavailable`: the command may
  say that the drive cannot be made, with a line `devpanel-unavailable: <reason>` and a
  non-zero exit, as a test drive command does ("One application snapshot per run"). The
  check is `unavailable` with that reason. Such an exit is never one of
  `unavailableExitCodes`, so no sync follows it.

**Shared application content, pinned per run.** Every command of the tier, `create` and
`syncDependencies` included, gets the run's `DEVPANEL_RUN_ID`, and runs as the SSH account
(the tier has no command kinds). A tier whose instance composes the candidate with content
staging holds besides it (a framework candidate tested inside an application) must take
that content from a snapshot pinned by the run id, as the full tier does ("One application
snapshot per run"), not from what staging holds at each `create`: an instance is created
again after a pause, a drive in doubt, a stale start or a manifest change, and a deploy in
between would otherwise put newer content under the run's candidate. `create` takes or
finds the run's pin and builds from it; `syncDependencies` (which only follows a `create`
in the same drive) reads that pin; both report unavailable when the pinned version is gone.
`load` and `restart` replace only the candidate's own paths in the running instance, so
they need no pin. The limit stays: the pin is the content as deployed at the run's first
drive, and content that already needs a newer candidate base than the run's fails every
drive of the run.

**A run that changes dependencies.** An instance runs on the stage's installed dependencies
and cannot install: no network, shared read-only trees. A run whose revision changes a
dependency manifest therefore gets them installed on the whole stage, base instance and
every instance alike, and production gets them with the later release. There is no install
inside an instance and no fallback to another tier.

| | |
|---|---|
| when | `create` answered one of its `unavailableExitCodes` and the revision's changed paths hold a manifest: a file named `package.json`, `package-lock.json`, `npm.sh`, `dnf.sh` or `node-version`, or one of `syncDependencies.manifests` |
| what runs | `syncDependencies.run` in the candidate directory, `{{instanceName}}` naming the owner and `{{changed}}` replaced by those paths, each shell-quoted as one word (so `printf '%s\n' {{changed}} > "$list"` makes the list a script wants); then `create` again |
| another run's sync stands | `create`, refused, waits while a live process answers for that sync (its drive reverts it as it ends; bound 3600 s, a wait excused from the wall clock), then asks again; a sync reverted between the refusal and that reading is seen in the host journal and `create` asks again too. A sync nobody answers for (its revert failed, its process died) is not waited on: the check is `unavailable` and environmental (`environmental: {cause: 'dependency-sync', by}`), naming the run, its manifests and its state |
| the stage refuses (`unavailableExitCodes`) | the check is `unavailable` with what the script said: a differing manifest this revision did not change (the stage moved ahead of the run's base: start the run again from the current base), a change that needs a release, or another run's dependencies standing (two syncs that begin together). `busyExitCodes` on the sync would make an exit a wait instead |
| the install fails | a failed check, with the script's words: the author's round |
| a revision that changed no manifest | `syncDependencies` is not run; with no other run's sync on record the check is `unavailable` as without it, saying that the stage moved ahead of the run's base |
| time | the whole step is a wait (`dependency-sync`), not charged to the wall clock |
| the revert | `syncDependencies.revert.run` (default bound 1800 s), by the drive that synced as it ends, after it destroyed its own instance (which runs on the synced set): `dependencySync.reverted` on the check, `settled` on `run.dependencySyncs[]`, a wait (`dependency-revert`) excused from the wall clock. Every drive of a manifest-changing run therefore syncs and reverts, two base restarts. It must succeed when nothing of this owner is installed |
| a revert that fails | the record stays (`state: revert-failed`, `revertFailed`); the run's end or pause, its deletion and the panel's start try again, delivered or not: the stage must stay on its deployed set |
| the panel's start | a sync whose record no live or unknown process holds is judged by its run: no longer driving, gone, or still marked live with a run lock whose owner is proved dead, it is reverted |
| another run's instance | a sync and a revert stop every instance on the stage. The host journal (`syncs.jsonl` beside the slots: `sync`, `synced`, `sync-not-installed`, `revert`, `reverted`, `revert-failed`, each with owner, run and manifests) tells the other runs: a drive that failed while another run's sync or revert happened is `unavailable` and environmental (`result.environmental`), driven once more whatever `retryFailed` says, the second answer standing (a pass is `recoveredFrom: environmental`); a held instance such an event stopped since its last drive is replaced. The run records each case on `run.stageDisturbances[]` with a `stage-instance-disturbed` event |
| who reads the record | other runs (above) and the supervisor: readiness lists `stagingSyncs`, every sync standing now with its run, manifests, state, the instances it stopped and whether a live process answers for it (`sync-records.mjs` `standingSyncs`) |

The record of a sync is `sync-<owner>.json` beside the instance slots, written before the
command runs, rewritten whole (written beside and renamed over, so a reader sees one complete
record or the next) and removed when the revert succeeded; a revert that fails keeps it for the
run's end, its deletion or the next start. A sync, and its revert, stop the other runs'
instances on that stage and mark them stale (the stage's own behaviour): the journal tells
those runs, so a drive it cut is environmental rather than failed, a held instance it
stopped is replaced before the next drive, and a `create` refused meanwhile waits for the
revert. The stage-wide install itself is the stage tooling's; a per-instance install
would spare the other runs both restarts.

**Who may destroy what.** The panel keeps one slot per instance beside the drive slots
(`instance-<n>.lock` and `.json` under `issues/.drive-slots/<host>/`). The lock carries the
owning process's identity (`runtime/lock.mjs`) and is held for as long as the instance
exists. An instance whose lock a live process holds is never destroyed by anyone else; one
whose owner is proved dead is destroyed by whoever takes the lock next (a drive looking for
a slot, a run's end, the sweep at the panel's start); an owner that cannot be proved dead
keeps its instance. A run that resumes in a new process finds its own name on record,
destroys that instance and creates a new one: what an instance holds after its owner died
is not known. An instance whose destroy failed keeps its record and counts against the cap
until a later attempt removes it.

**What a drive records.** `result.stageInstance`: `name`, `root`, `host`, `slot`, `cap`,
`fresh`, `slotWaitMs`, `createMs`, `startMs`, `startWaitMs`, `readyMs` (first drive) or
`loadMs`, `restartMs`, `readyMs` (later), `state` (`live`, `destroyed`, `not-created`) and
`destroyed {reason, durationMs, passed}`, and where they apply `dependencySync {files,
durationMs, outcome, reason}`, `recreated` (a stale instance made again) and `replaced` (the
earlier instance destroyed for a manifest change). The run keeps `dependencySyncs` (each
sync, and `settled` once reverted or left for the release) and `stageInstances`: one entry per
instance it ever had, with those times, the number of drives it served and how it was
destroyed. The check summary and the run explanation say it in a sentence.

**What it does not change.** The tier still has no full baseline drive and no selftest history, so no history key names an instance. Without `syncDependencies` a
dependency change in a *later* revision is loaded without an install, as in base-instance
mode: only `create` checks it.
Under structured confinement (`kind` on the commands) `instance` is refused, because
creating an instance reads the candidate and manages units.

### The full verification on a stage instance

On a staging host where any project declares `modules.instance` (one verified through its
instances, `fullVerification: instances`, included), the full verification
(tactical-playbooks.md "Full verification cycles") never releases to, loads into,
restarts or writes the base instance. It starts no run there: for each project it snapshots
the development checkout as it stands (always a `working-tree` snapshot, whatever base the
project's runs take, under the delivery locks), creates a dynamic instance of the cycle's own from it with the tier's `create`
(so the framework is composed with its application exactly as the modules tier does it),
`start` and `ready`, then runs the whole suite and the whole browser run declared here, then
the tier's `finallyCommands` and these:

```yaml
    modules:
      # ... the tier, with instance: as above ...
      instance:
        # ... root, create, start, destroy ...
        fullSuite:
          # The whole selftest suite on the instance; never a filter.
          test: { id: full-suite, run: '/opt/stage-tools/full-suite.sh {{instance}}', report: selftest, timeoutSeconds: 3600 }
          # The whole browser-check run, required when the tier declares `browser`.
          browser: { id: full-browser, run: '/opt/stage-tools/browser-check.sh {{instance}}', timeoutSeconds: 1800 }
          # What the instance produced, printed into the drive's logs so it outlives the instance.
          finallyCommands:
            - { id: collect-log, run: 'cat {{instance}}/runtime/log/current/project.log' }
```

For independent suites, set `modules.instance.fullSuite.parallelBrowser: true`.
The default is serial. Enable it only when the browser can start on a clean
instance without data from the selftests and both commands can run concurrently
without sharing mutable external fixtures. The test command itself must provide
the selftest report. Browser and collector commands cannot declare reports in
this mode. Each instance runs its own collectors.

The selftests claim a slot first. A second instance runs the browser using the
same snapshot, pinned host and drive ID, with a separate reconstruction and
instance name. Both trees must have the same content hash. If the pool is full,
or the host refuses the second start as busy and cleanup succeeds, the browser
runs on the live selftest instance after the suite. A one-slot configuration
uses the original serial drive. An executed browser failure cannot trigger a
serial retry or be cleared by a passing selftest rerun.

The cycle entry records `browserDrive` with its mode, duration, result and
fallback reason. The output page reads both branches. The browser directory is
`checks/full-verification-browser` or `checks/full-verification-browser-serial`.
The main evidence directory also holds the browser command log and stdout for
baseline comparisons. A completed browser releases its slot before selftest
reruns. A separate browser instance needs a successful removal receipt for
its host, root, name and run. The serial fallback keeps the primary instance.

When the create command reports a base release digest or a golden copy,
every fresh instance in the same verification must report matching values.
The host's creation message must identify that instance's name and root.
Duplicate, malformed or conflicting markers prevent a combined pass. This
also applies to split selftests. Providers that emit neither marker keep
the host, source and command checks described here.

Set `DEVPANEL_SERIAL_VERIFICATION=1` on the service to disable browser
and selftest splitting and concurrent private checks during verification.

Verification claims its requested slots or receives a refusal before the
cycle wakes private checks. On a memory-constrained host, set
`modules.instance.fullSuite.sharedSlotLimit` to limit competing private checks
during verification. With a normal four-slot pool and a shared limit of two,
slot zero stays reserved and a private check may use slot one once it is free.
An occupied higher slot also counts against the budget. A limit of one keeps
all private checks on that host waiting for thaw. Omit the limit to use all
spare slots. This setting does not evict other running work, reduce the
verification suite's own slots or change the pool size after the cycle.

#### Run the worker and the other service threads on separate instances

Set `modules.instance.fullSuite.parallelSelftest` to `true` for the
`@boilerplate/tooling/stage-module-selftest.sh {{instance}} <starter> --all`
command with a direct selftest report. Use this only for instances with
independent data and no shared external fixtures. It needs two slots. A browser
runs on the second instance after the service selftests, alongside the longer
worker drive. A confirmed reservation refusal moves both commands to the first
instance, in order. The browser has its own command result and both log files
even when it shares an instance. A selftest rerun cannot clear a browser error.
Set `parallelBrowser` as well to give the browser a third slot. Below the
requested cap or without the partition driver the suite uses the ordinary
full command, with the separate browser if configured and possible.

With all three drives enabled, the worker takes its slot and boots first.
Its successful readiness probe starts both shorter drives alongside the
worker tests. This avoids three simultaneous cold frontend builds. A failed
probe starts neither sibling and establishes no coverage. With two drives
only, the second may start as soon as the first holds its slot.

Each instance lists **all** service threads, tests and planned skips. One runs
the worker and the other runs the remaining threads. Each thread keeps its
original scheduling rules and test order. The extra slot is optional. If a
slot is unavailable or the host rejects the extra start as busy and confirms
removal, the first instance runs the remainder after a complete worker result.
Any uncertainty about execution or cleanup blocks this fallback.

The secondary instance releases its slot as soon as its tests and collectors
pass and its own inventory is complete. With the browser on that instance,
the worker can finish first. Its instance can then be released on the same
terms once the service instance has passed readiness and no longer needs a
fallback. A failure keeps its instance available for named reruns.
The join checks both inventories again, including the saved
output of a released instance. Failed removal prevents a green verdict.

The two outputs end in `selftest.partition`. Each includes a versioned plan and
its own results. The engine requires identical inventories, a matching host,
base commit and content hash, successful required collectors, and exactly one
verdict per assigned thread and test. Both commands must exit on their own
with a code that agrees with their failures. A partial suite cannot count as
coverage or receive an inherited pass. A complete suite produces the usual
`selftest.report` for comparison. Both original inventories and outputs stay
in the checksummed evidence directory. Read the other instance's logs under
`checks/full-verification-others` or `checks/full-verification-others-serial`.
The cycle entry records counts, instances, times and fallback in
`selftestPartitions`. Named reruns go to each instance where the test failed.
The two instances may rerun tests concurrently. Each instance runs one command
at a time. A shared key receives one verdict and one history entry per drive.
The rerun record keeps each instance's observations. Every original failing
thread must pass on its own instance before the key can count as flaky.
The cycle waits for both commands to settle before it releases the instances.

Every command names the instance (`{{instance}}` or `{{instanceName}}`); none takes
`{{files}}`, `{{filter}}` or `{{filters}}`; the tier's own `finallyCommands` must name it too
once `fullSuite` is declared, and a selftest report must be collected (the suite or a
finalizer with `report: selftest`). The instance's name is derived from the cycle and project
as tactical-playbooks.md "Full verification cycles" states, apart from the drive id `fv-<cycle id>-<project>`
(the drive's `DEVPANEL_RUN_ID`, its directory and snapshot ref), it takes an instance slot of
`testDrive.maxInstances` and waits for one, as a run's does (no drive slot), and it is
destroyed when the drive ends, whatever the outcome; an interrupted cycle's instance is
destroyed at the next start (`recover()`, and the sweep of dead owners). Everything the drive
wrote stays under `issues/.verification/<date>/<cycle id>/<project>/`: the logs and outputs
of every command in `checks/full-verification/` and `drive.json`.

Refused, never released to the base instead: a project on such a host without `modules.instance`
(`HOST_HAS_INSTANCES`) and one with `modules.instance` but no `fullSuite`
(`FULL_SUITE_UNDECLARED`); `config:check` warns of the second. A project declaring
`modules.browser` without `fullSuite.browser` gets an `incomplete` entry (`BROWSER_CHECKS_UNBOUND`),
never green; `config:check` warns of it too. Tests the suite reports as skipped (an instance
has no outbound network and no provisioned secret) are listed as `notOnInstance`, neither
failures nor passes. Add `fullSuite` to a project file only once the panel runs code that
knows it: an older panel refuses the unknown key.

**The rerun of failed tests alone.** When the whole suite failed on named tests and nothing
else, each failed test runs again alone on the same instance before the cycle destroys it. A
test that passes alone is flaky: it does not make the entry red, and it is never silent. A
test that fails again, or whose rerun proves nothing, leaves the entry red as before. The
rerun is on by default. It needs a command that selects named tests; a whole module is never
rerun in place of a test:

```yaml
        fullSuite:
          # ... test, browser, finallyCommands ...
          rerun:
            # A command of its own: {{test}} reruns one test per command, {{tests}} the failed tests of one module.
            test: { id: rerun-tests, run: '/opt/stage-tools/selftest-tests.sh {{instance}} {{tests}}', timeoutSeconds: 600 }
            # Or, instead of `test`: the tier's own test command takes test names where it takes filters.
            # namedTests: true
            maxTests: 10    # the default
          # rerun: false    # opts out
```

With neither `test` nor `namedTests` the entry records `cannot-select-named-tests` and stays
red as before. Declare `namedTests` only once the tier's selftest CLI is known to run a test
named in place of a filter. `rerun.test` follows the template rules of `{{filter}}`, names the
instance, and its id is unique beside the tier's and the suite's own.

What decides it, and what the entry records (`rerun.reason`):

- no rerun for a failure that is not a failed test (`not-a-test-failure`): the instance did
  not stay up (a failed create, start or ready), the suite timed out, was killed or did not
  run, another required command (a collector) failed or was skipped, a selftest report could
  not be read, or a failed entry is a whole suite or thread;
- no rerun when the suite's reports name more distinct failed tests than `maxTests`
  (`over-bound`), counting tests inherited from the previous green cycle too. The bound only
  decides whether an entry the gate made red is rerun: an entry whose gate passed, every
  reported failure inherited, stays green however many there are;
- otherwise the failed tests not inherited from the previous green cycle are rerun, each
  drive in `checks/full-verification-rerun-<n>/` beside `checks/full-verification/`. The
  drive is not fresh: no load, no restart, only the rerun command and the collectors.

A test passes alone only when its command ran and passed (or ended by its own exit while its
report fails another test of the group), the collectors passed and the report names it `PASS`.
A rerun that times out, a failed collector or an unreadable report is `not-observed`, never a
pass. Every test passed alone: the entry is green with `flaky` named in `cycle.json`, the
verification API and the `verification-ended` event. Each flaky test is written to
`issues/<project>/.selftest-history/` as a failure and a pass on one tree, so the unstable
classification sees it. The project's open flaky-test issue gets a note, or one opens
(`openedBy.from.subject: flaky-tests`). The checkpoint chain runs as for any green cycle. A red
entry's issue lists only the tests that failed twice and names the flaky ones apart.

The rerun runs on the state the whole suite left, with no restart. Leftovers can make a test
fail again (red, as before), and a test that failed only beside others and passes alone is
exactly what the flaky record is for.

### Module pool and hook reader

An application that composes a framework through symlinked collections names it:

```yaml
# projects/instance-a-project.yaml
id: instance-a-project
framework: framework-project      # a configured project that names no framework itself
```

The framework and every project naming it share one pool of modules, read from the
members' checkouts under each member's `testDrive.modules.collections`; each module
belongs to the member whose real checkout holds it. A coding run locks the modules it
affects in the pool, so issues touching disjoint modules run in parallel and issues
sharing one wait (docs/execution-contract.md "Module locks").

The framework may declare how hooks are read, so that a revision changing a hook's
argument signature widens its affected set to every subscriber in the pool:

```yaml
# projects/framework-project.yaml
modulePool:
  hookReader:
    run: node @framework/tooling/hooks-as-json.mjs   # a wrapper around the framework's declaration tooling
    timeoutSeconds: 120
```

The command runs with its working directory at a candidate tree (the run's revision,
its base, or another member at its HEAD with the candidate's framework collections
and the other top-level entries that a member links from the framework),
inside the panel's local check fence, read-only and offline, and must print one JSON
object:

```json
{ "declarations": [{ "module": "@c/a", "hook": "saved", "signature": "(record, user)" }],
  "subscribers":  [{ "module": "app-modules/shop", "hook": "saved", "parameters": "(record, user)" }] }
```

Declared, a reading that fails blocks the revision's modules check (`unavailable`)
before a drive starts; Refresh checks reads again. A
subscriber in another member is tested by that member's own modules tier on its staging
host (a subscriber drive). Without a reader anywhere in the pool, hooks are not read.

The reader runs on every candidate before its drive: each revision, the base once, the merge
of an approved revision onto a moved source, and a revision re-expressed in a resumed run.

Two more lists are optional. Each stands on its own: one that is missing or malformed is
reported, and the hooks beside it stay usable.

```json
{ "dependencies": [{ "module": "app-modules/shop", "dependsOn": "@c/a" }],
  "contents":     [{ "module": "@c/a", "identity": "…" }] }
```

`dependencies` names each module's direct dependencies, one entry per pair. `contents`
gives, for each module of the tree, the identity a stored selftest result of these bytes
would carry ("Stored selftest results" below). Both must come from the framework's own
code: the panel looks modules up in them and derives neither.

### Stored selftest results

When the framework keeps each module's last passing selftests in
`<collection>/<module>/testresults.json`, a modules drive reuses them. Nothing is
configured for it: the test template stays as it is, for example

```yaml
test: { id: module-selftest, run: '@framework/tooling/stage-module-selftest.sh {{instance}} <starter> {{filters}}', report: selftest }
```

The panel reads the script the template names from the candidate. If the script's text
holds `--results=`, the drive is called with `--results=<file>` before the modules.
Otherwise the command is unchanged. The template must use `{{filters}}`, name a script of
the candidate's own tree and declare no command `kind`. How a drive, a delivery and
parallel runs use the records: execution-contract.md "Stored selftest results".

**What the framework must provide.** The drive's option and its answer, and a reader
(`modulePool.hookReader`) that prints all four lists above. Until a reader prints them:

- *no `dependencies`*: direct dependents are not named. Every other module of the tree
  runs in an extra drive, which can take as long as the whole suite, makes other runs of
  the pool wait for the modules it tests, and blocks only what the revision is shown to
  have broken. Its limit is `instance.fullSuite.test.timeoutSeconds`, or the usual
  formula capped at 3600 s.
- *no `contents`*: after an interrupted check, a record the panel did not write cannot be
  tied to the tested content. The file stays, the panel does not use it, and the report
  names it; a person's own selftest command could still take it.
- *no reader at all*: subscribers in other projects are not read either. "Not read" does
  not mean there are none.

**Switching it on, in this order.**

1. Deliver the framework's reader and run it by hand in the framework and in every
   application. A declared reader that fails makes each modules check `unavailable`.
2. Build the front end and restart the panel. Nothing of this section is live before the
   restart, and older panel code refuses a reader that prints the two new lists. Runs
   started before it end on the path they began on.
3. Declare `modulePool.hookReader` in the framework's project file before new coding runs
   start. A run keeps the pool it was started with.

**What to check first after the restart.**

1. The panel shows no stale-code banner.
2. `git check-ignore <collection>/<module>/testresults.json` succeeds in the framework and
   in every application. Where it does not, no result is written. Where a project tracks
   such a file, its checks say "stored results are not used" and name the file.
3. A start preview lists modules with reasons, says "stored results: supported" and shows
   no "other modules of the tree".
4. A small run's check reads "stored results used", not "without stored results". The
   latter names the reason: usually a format the panel does not know.
5. After its delivery the file exists and `git status` shows no new path.
6. A second run on a neighbouring module shows the first one reused.

**The formats** are the framework's (its `documentation/incremental-selftests.md`, "Stored
results"); the panel reads their fields in `gui/server/runtime/stored-results/format.mjs`
only. What it relies on:

- the set and the answer are `{ schema: "module-testresults-set/v1", records, failed }`, with
  objects keyed by `<collection>/<module>`: a record, or the reason of a failure;
- a record carries `content`, the identity that the reader's `contents` gives for the same
  bytes, and its `tests` with threads and times;
- a reused module is in neither object: the selftest report has each of its tests as a skip
  with `reused`;
- each report entry names the `module` of its test.

An answer that differs, such as one of an older framework, is refused: the drive runs again
without stored results, and that script is not asked again until the panel restarts. It costs
reuse and an extra drive, never a false pass.

**Reuse inside a full verification.** A cycle queues its stages per host and drives
different hosts at the same time, so two applications of one framework on two hosts are
tested side by side and neither can wait for the other's results without giving that up.
One after the other, the second would save at most its own suite, which is what running
beside the first already saves in elapsed time, and the shared modules would no longer be
tested in both applications. The order is therefore unchanged and a cycle reuses nothing.

**What the selection would have missed.** With a hook reader, the panel keeps the content identity
of each module that a cycle's whole suite tested and the modules that failed
(`<pool>/cycles/<project>.json`). A module that fails in the next cycle with the same identity, and
passed in this one, is a failure that testing by changed modules would not have caught. The cycle's
entry names it (`storedResults.selection`: the module, its tests and the modules changed since), and
the issue of a red stage says it.

### The targeted tier: named selftests on a repair revision

For a project whose coding runs use the modules tier, configure the exact-name
commands under `infrastructure.testDrive.modules`:

```yaml
timing: approved
targeted:
  test: test-scripts/run-selftests {{instance}} --tests {{tests}}
  browser: test-scripts/run-browser-scenarios {{instance}} {{tests}}
```

Each command receives its names as separate arguments. The selftest command
prints its selftest report, and the optional browser command prints a
`PASS` or `FAIL` verdict with the exact `module/scenario` name. The module
drive still prepares the instance and runs its finalizers. These commands also
serve a diagnostic variant whose author names the checks to run.

When a run accumulates earlier attempts on the same issue, its first revision
also probes a browser scenario if it edits that scenario's definition and two
distinct earlier revisions failed it. A strategy with concurrent checks starts
the named browser command alongside the first audit. On repair revisions the
audit waits for the named results. The full modules drive gates delivery in
both cases.

For a smoke/full target, declare the targeted tier alongside its smoke:

```yaml
tiers:
  smoke: [prepare, start, readiness]
  targeted:
    command: run-selftests     # keeps its kind, needs, position and timeout; only its `run` is replaced
    run: "npm run selftest -- --only {{tests}}"
    always: [prepare, start, readiness, collect-selftest-report]
    maxTests: 20               # default; more names than this run the smoke instead
```

When the previous revision's failed drive or an open blocking finding names failing
tests, the next revision runs `always` and the template, in declared order, instead
of its smoke, and its audit waits for the result. **Closure still takes only the full
drive**, so an approved revision still gets one, from scratch: the tier saves a full
drive on a repair that does not work, and costs a little on one that does. The run
record and metrics measure that (execution-contract.md "Reviews").

Validation refuses a `command` that is missing, a finalizer, a service or not
required; an unknown id in `always`; a selected command whose `needs` or `join` is
outside the tier; a tier with no `report: selftest` command, since the report is what
proves the named tests ran; and a `run` that is not the template form below.

Test names come from agents and test output, and each is shell-quoted once when the
template is filled. So validation accepts only a form it can prove keeps them as plain
arguments, rather than trying to read shell syntax:

```
command word... {{tests}} word...
```

- Single spaces separate the words, and `{{tests}}` appears once, as a word of its own.
- `command` is a literal name or path (letters, digits, `_ . / -` and `@`, the first character of a Boilerplate collection), never a shell
  builtin or reserved word, and never a program whose purpose is to run its arguments
  (`env`, `xargs`, `sudo`, `sh`, `bash` and the like, by any path).
- Every other word uses only letters, digits and `_ @ % + = : , . / -`.

Quotes, expansions (`$HOME` too), redirections, pipes, `;`, comments, assignments before
the command, `--only={{tests}}` and several lines are all refused. **Anything more
complex belongs in a script the template calls.**

**The remaining limit:** validation cannot see what a called program does. A script
that calls `eval`, runs `sh -c "$*"` or builds a command line from its arguments
defeats the quoting. A program given an option that runs code (`node -e {{tests}}`,
`find . -exec {{tests}}`) does the same. Pass the names on as `"$@"`.

### Baseline cache: one base drive per exact key, across runs

`testDrive.baselineCache` keeps each tier's base drive under
`issues/<project>/.baselines/<key>/` (files under `issues/`, no service) and
reuses it in a later run **only on an exact match** of every component:

| Component | How it is computed | Why |
|---|---|---|
| base commit | `run.workspace.baseCommit` | the bytes the base drive ran. Working-tree snapshot commits are a function of content and HEAD (no run id, HEAD's date), so an unchanged checkout repeats its commit |
| target definition | sha256 of the tier's target as resolved (commands, confinement, SSH destination, retry) | any change to the drive is a miss |
| staging files | sha256 of each `baselineCache.stagingFiles` name from `infrastructure.staging.files`, read over SSH (for example `deployment-scope`, `framework-version`) | the application snapshot on staging |
| environment | sha256 of `baselineCache.environment`'s output, run as the SSH account, never in a candidate: hostname, machine id, every installed Node; where a scope file names application paths, also their content hash | the host and runtimes; a scope lists paths, not their bytes |

The identity is read for every check, and a baseline the run already holds is
reused for a later revision only under the same identity, so staging or the
environment changing mid-run means a fresh base drive. A base drive whose
identity changed during it, or could not be read after it, is never reused. The environment command
must fail when any read fails (list and hash the application in separate
steps, so an unreadable file or directory exits non-zero instead of hiding
inside a pipeline). A component that cannot be read means no lookup and no store (recorded on
`baselineChecks[].cache`). The identity is read again after a base drive and the
entry is stored only if both reads agree. A hit is copied into the run as
`checks/base-<key>/`, verified file by file against the entry's manifest (a
damaged or partial copy is a miss), and recorded as `baselineChecks[].reused`
`{key, entry, fromRun, capturedAt}` and on the check's
`baselineComparison.reused`; comparisons, logs, archives and the confirmation's
read-only checks root read it where they always have. Entries older than
`maxAgeDays` (14) and the oldest beyond `maxEntries` (12) are pruned at each
store. A hit saves the base drive, which runs beside the candidate's: it
lightens staging, and shortens wall time only where the candidate was waiting
for the base.

### How many drives a host runs

A staging host's CPU and memory are shared: each drive boots a full instance, and
projects may share a host. `testDrive.maxConcurrentDrives` in the host settings
(default 2) is how many drives one host runs at a time, counted across projects and
processes. A drive over it waits, is never failed for waiting, and can be stopped. Every
drive counts: candidate and base, smoke and full, a retry, a diagnostic drive. A base reused
from the cache is not a drive, a kept smoke instance holds no slot while it waits for its
full drive, and local checks are not capped.

A modules-tier drive on a stage instance of its run's own ("A stage instance per run")
takes no drive slot and no admission: it boots nothing per drive and loads into nothing
shared. What bounds the host then is how many instances exist, `testDrive.maxInstances` in
the host settings (default 4, counted across projects, lowered by a project's
`modules.instance.max`; keep it at or below the stage's own cap). A run over it waits for an
instance to be destroyed, with the same record and wall-clock rule as a slot wait. Such
drives do not queue behind a base-instance drive either, so use one mode per staging host.

On a shared physical host, the optional host setting
`testDrive.pauseNewInstancesAt` takes a percentage in (0, 100]. A reading
at or above this Linux memory PSI `some avg10` threshold defers a new
instance, records a `memory-pressure` wait and releases the admission
ticket. An optional parallel branch falls back to its serial path.
Existing instances can finish. After 90 seconds of continuous pressure
the drive reports infrastructure unavailable. Omit the option for unrelated
hosts. A kernel without PSI uses the ordinary slot policy.

The drive samples the panel host's available memory, swap usage, swap I/O
in pages and PSI. It measures GC on the panel's own main isolate. An optional
finalizer named `collect-instance-memory` may report systemd's byte counters
`MemoryCurrent`, `MemoryPeak`, `MemorySwapCurrent` and `MemorySwapPeak`
as `key=value` lines. Peaks cover the life of the instance. Command CPU
profiles can separately report time attributed to the garbage collector.
These observations appear under `resources`, never affect the verdict and
cannot establish what caused a timeout.

Returning a slot wakes local waiters for the same host and pool. Each retries
normal admission, including the verification gate and the disk locks. The
one-second poll remains for releases in other processes and missed notices.

A modules-tier drive in base-instance mode loads its candidate into the host's stage instance, so it holds the
host whole: it takes the host's admission lock (`exclusive.lock` beside the slots), then
every slot, taking none while any is held, and keeps them all until it ends. Every other
drive takes its one slot only while holding the admission lock for that moment, so once a
modules drive holds the lock no other drive is admitted, a drive already running finishes
first, and modules drives queue one after another. Drives that load nothing into the stage
instance (isolated smoke, full and diagnostic drives) still share the host up to the cap
among themselves; `maxConcurrentDrives: 1` serialises those too. The wait is on the check result
(`driveSlot`), counted as check waiting in run metrics (`driveSlotWaitMs`) and, with no
seat turn running, not charged to the wall-clock budget (execution-contract.md "What the
wall clock counts").

A host is what SSH itself would dial: the `hostname` of `ssh -G` for the target's
reference, read once per drive, so two aliases of one `HostName` share a count. DNS is not
consulted: a name and its IP, or a `CNAME`, are two hosts unless the config gives them one
`HostName`. Every connection of the drive is then pinned with `-o HostName=`, so a reference
or alias changed mid-drive cannot send it to a host it is not counted on; the alias's user,
port, identity and proxy still apply. Two things end a drive `unavailable` before it connects:

- `ssh -G` still failing after 5 minutes of retries (a wrapper named by
  `DEVPANEL_SSH_BIN` must answer it).
- Pinning would change the connection. `Match host <alias>` stops matching once the
  hostname is fixed, so the settings it holds would be lost; the error names them. Use
  `Match originalhost <alias>`, or move the rule below the `Host` block that sets `HostName`.

### Measuring a host during concurrent drives

This answers one question: with the current two drives, does resource-driven slowdown or
instability remain, and does one-drive operation improve it? Bytes held in swap do not
answer it: pages can sit in swap with nothing short of memory. A shortage shows as swap
traffic and pressure while drives run.

A person does this. Seats have no SSH to the host and a run's checks drive one revision at
a time, so no run can produce the measurement. You need SSH to the staging host and a shell
on the panel host.

**1. Sample the host.** `tools/staging-host-sampler.sh` needs only bash and awk there. Log
in as the account the target's SSH reference logs in as: its `drive_units` column counts
that account's user units, or the system's for root, which is where the drives' units are.

```sh
scp tools/staging-host-sampler.sh <host>:
ssh <host> 'nohup bash staging-host-sampler.sh --label two-drives --duration 3h </dev/null >sampler.log 2>&1 &'
ssh <host> 'date -u'; date -u   # note any difference: samples carry the host's clock, drive records the panel's
```

`--interval` is 5 seconds by default. The output is
`host-samples-<label>-<UTC start>.tsv` in the directory it started in, the login's home here
(`--output` names another), and it stays on the host until you copy it back. It takes one
line per sample, comment lines naming the host, kernel, CPU count and which pressure files
exist, and it refuses an existing file. Interrupting it (`kill <pid>`) keeps what it has.
Start it a few minutes before the first drive, so the record shows the host at rest.

| Columns | What they say |
|---|---|
| `ts_utc`, `elapsed_s`, `drive_units` | the sample's time; `devpanel-check-*` units running. A drive can hold several units, and a kept smoke instance has units and no slot, so this says "something is running", not how many slots are held |
| `swap_used_mib`, `swap_cached_mib`, `swap_total_mib` | bytes held in swap |
| `swap_in_pages_s`, `swap_out_pages_s`, `major_faults_s` | swap traffic and disk-backed page faults over the interval |
| `mem_available_mib`, `mem_total_mib` | memory left |
| `mem_some_pct`, `mem_full_pct` | share of the interval tasks stalled on memory (`/proc/pressure/memory`); `full` means every non-idle task did |
| `cpu_some_pct`, `load1/5/15`, `procs_running`, `cpu_busy_pct`, `cpu_steal_pct` | waiting for CPU, and how busy it was |
| `io_some_pct`, `io_full_pct`, `cpu_iowait_pct`, `procs_blocked` | waiting for disk, where swapping also shows |
| `cg_*` | the same for the sampler's root cgroup (`/sys/fs/cgroup`), where it offers them |

`NA` means the host does not offer the figure, or a first sample has no interval behind it. It
is never 0. A kernel without pressure data reads `NA` in the pressure columns and the file's
header says so: that is no evidence of low pressure. Then judge from swap traffic, major faults,
`procs_blocked` and `cpu_iowait_pct`, and write in the issue that pressure was not measured. In a
container (`# virtualization:`), `/proc` may describe the whole machine or the container depending
on how it was built, so name in the issue which you read; the `cg_*` columns are the container's own.

**2. Measure both settings.** Sample one period at each setting, each with its own label:

- *Two drives*: the current setting, `testDrive.maxConcurrentDrives` absent or 2 in the host
  settings.
- *One drive*: set `"testDrive": { "maxConcurrentDrives": 1 }` in `host-config/settings.json`,
  keeping any other `testDrive` key. Put the earlier value back afterwards.

The setting is read when a drive starts, with no restart, and it applies to every staging host of
this panel. A drive already running or waiting keeps the cap it read, so change it with no drive
in progress. `totals.byCap` below shows what the drives read. Runs on the host for other reasons
count against both periods alike: leave them out or name them.

Compare like with like: the same projects, playbooks and kinds of work, and enough drives in each
period to say something. The drives must actually overlap in the two-drive period. Base drives count as
load, and one reused from the baseline cache is no drive, so a period of repeats is lighter: compare
`totals.byKind`. A person starts the runs in the usual way, so this spends what those runs spend.

**3. Get drive time, queueing and failures** for each period, on the panel host, from `gui/`, after
that period's runs have finished. Name every project that drives this host:

```sh
npm run --silent drive-records -- --project <id> --project <id> --from <utc> --to <utc> > drives-two.json
```

| Figure | Field of `drive-records` | Record it comes from (`runs/<run-id>/run.json`, or the bundle's `<id>.runs.json` once packed) |
|---|---|---|
| Drive time | `driveMs` (`durationMs` less the wait), `totals.byTier.*.passedDriveMs` | `at` and `durationMs` of `checkResults[]` and their `attempts[]`, `priorCheckResults[]`, `reconciliations[].checks`, `baselineChecks[]`, `diagnosticDrives[]`; `checkHistory[].runs[]` for an earlier revision |
| Queueing | `waitMs`, `cap`, `host`, `totals.byTier.*.waitMs` | `driveSlot` on those records (`waitMs`, `cap`, `host`); `driveSlotWaits[]` by `dir`. `metrics.time.driveSlotWaitMs` on `GET …/runs/:runId` is the same per run, as a union |
| Failure rate | `result`, `failed`, `timedOut`, `totals.byTier.*.notPassed` | `result` and `commands[]` on those records; `checkHistory[].result` and `gating` |
| Which tests failed | run `npm run --silent selftest-history -- --project <id> --test <name>`, or read the file | `issues/<project>/.selftest-history/<runId>.jsonl`, `commands[].failed` and `asNew`, by `at` and `dir`; the command logs in `runs/<run-id>/checks/<n>/` |

A null is not recorded, never 0: `checkHistory` keeps no result for a retried attempt of an earlier
revision, no slot for it and no cap or host for any of its drives. Those read null and stay out of the
means, whose `of` says how many they cover. `npm run overview` averages over all history, so it
does not answer for a period.

Only remote drives count; local checks are left out. `checkHistory` does not say which a drive was,
so a drive with no record of its own, slot or wait to say so takes its run's target, only when the
run's other records, `checkRefresh`, `checkRefreshHistory` and `resolved-playbook.json` all agree on
one. Where they do not (a target that changed between remote and local, a packed run with no other
record, a packed run that was refreshed, whose first target its record no longer shows) it is listed
under `targetUnknown`, in no total: if the list holds any, say so in the issue.

A drive holds the host from `at + waitMs` to `at + durationMs`. Those intervals, corrected by the
clock difference from step 1, are what to lay over `ts_utc`: which samples had two drives on the host,
and what the host was doing when a drive failed. Summarize what the drives were running through:

```sh
bash staging-host-sampler.sh --summary host-samples-two-drives-….tsv --busy   # samples with drive_units above 0
bash staging-host-sampler.sh --summary host-samples-two-drives-….tsv --from <utc> --to <utc>   # or a stretch by host clock
```

Each column gets its `samples`, `absent`, `nonzero`, `mean` and `max`. When `drive_units` itself is
`NA`, `--busy` finds nothing: use `--from` and `--to`.

**4. Read it.**

- *Active memory shortage*: sustained `swap_in_pages_s`, `swap_out_pages_s` or `major_faults_s`
  while drives run, together with `mem_some_pct` or `mem_full_pct` above what the host shows at rest.
  Swap traffic in the failures' stretches matters more than the mean. A high, flat
  `swap_used_mib` with no such traffic is parked pages, not a shortage.
- *CPU shortage*: `cpu_some_pct` well above rest and `procs_running` or `load1` beyond the
  CPU count of the header. `cpu_steal_pct` above rest points outside this host.
- *Slowdown*: `passedDriveMs` of the same tier, two drives against one. Set the wait beside it: one
  drive trades drive time for `waitMs`, so a run may take longer even as each drive speeds up.
- *Instability*: `notPassed` of the same tier, and whether those drives' `failed` and `timedOut`
  commands and failing tests fall in stretches of pressure or also occur without it. A timing
  failure in a quiet stretch is not evidence of a resource cause.

Then record the result in the issue, as a note on its page (*Add to this issue*, with the sample files and
`drive-records` outputs attached). Write:

- the periods (UTC), labels, settings, projects, and the clock difference;
- per period: drives by kind and tier, `passedDriveMs`, `waitMs`, `notPassed`, and the failing commands or
  tests with the sample values around them;
- per period: the `--busy` summary's swap traffic, memory and CPU pressure, and `swap_used_mib`;
- which figures were `NA`, and which scope `/proc` or `cg_*` described;
- the answer: does resource-driven slowdown or instability remain with two drives, and did one drive improve it?
- the decision about a further limit beside drive slots, from the first line that fits:

| What the record shows | Decision |
|---|---|
| Too few overlapping drives, or the figures that decide it are absent | Inconclusive: measure again, nothing is built |
| With two drives, no resource-driven slowdown or instability | Close it, with the measurement as the reason: the existing limit is enough |
| Two drives show it and one drive removes it, at a wait that is acceptable | Close it, with the measurement as the reason: the existing limit is enough at 1. Keep the setting at 1, and say so |
| It remains with one drive, or the wait at one drive is not acceptable, or what strains the host is outside what a slot counts (a kept smoke instance, load within one drive) | It goes ahead, for exactly that: name in what way the existing limit is insufficient and the figures that show it |

### One application snapshot per run

`DEVPANEL_RUN_ID` is the run's id. Every check command receives it: local and
SSH, `kind: candidate`, `kind: privileged` or none, services and joining commands,
finalizers, a stage instance's `create` and `syncDependencies` ("A stage instance per
run"), in every drive of the run (candidate and base, smoke and full, a
retry, refresh-checks, a reconciled candidate's revalidation, a diagnostic drive
(execution-contract.md "Diagnostic drives")). It is the same for
all of them and differs in another run. The `baselineCache.environment` command
receives it too. It is not part of the target definition, so it changes neither
the `targetKey` nor the baseline key.

It lets a command that stages shared application content pin that content by run:
the first drive to arrive pins what staging holds, later drives and their bases
reuse the pin, and a stage deploy during the run does not change what is under
test. The candidate and base of one revision can be the first drives together,
so creating the pin must be atomic. The pin must outlive anything that can drive
the run again, and the staging host cannot see which runs are live or retained:
pruning belongs to something that can (a project action on the panel's host), or
it must fail closed as below.

A drive that cannot obtain the run's pin must not stage something newer. A required
command declaring `reportsUnavailable: true` says so by exiting non-zero with a line
`devpanel-unavailable: <reason>` on stderr or stdout:

```yaml
- id: stage-content
  kind: privileged
  reportsUnavailable: true
  run: /usr/local/sbin/stage-pinned "$DEVPANEL_RUN_ID" || exit 1
```

The check result is then `unavailable`, not `failed`, and `result.error` names the
command and the reason (`commands[].unavailable` holds the reason). Commands after it are
skipped as after any required failure and finalizers still run; a required finalizer
that then fails does not change the result, and retains the remote candidate as
it always does. If another required command had already failed, the result stays
`failed`. An `unavailable` result is not retried and returns no author round; under
`required` it blocks closure, and refresh-checks can run it again. A base drive that
reports is not kept or cached, and its comparison says why there is none. A smoke
that reports keeps no instance. Without the line, or without the declaration, or
when the engine ended the command, a non-zero exit is an ordinary failure. Declare
it only on a command that runs no candidate code: candidate code could otherwise
block the check instead of failing it. An optional command or a finalizer declaring it is refused.

A pin needs one more step with a baseline cache: its key reads staging as it is now,
so after a stage deploy a run's pinned base drive would be stored under the newer
content's key, and a hit could stand for other content than the pin. The
`baselineCache.environment` command must print what `DEVPANEL_RUN_ID` pinned
(creating the pin the same way when it is first to arrive) and exit non-zero when
it cannot: two runs with the same pinned content then share an entry and no others do.

### The npm seed: a per-host cache, read-only to candidates

`refresh-npm-seed` (`kind: privileged`, so the candidate is masked, not
required) fills `/var/cache/devpanel/npm-seed` on the staging host from the **deployed
instance's own lockfiles**, never a candidate's: `npm ci --ignore-scripts` per
lockfile into a build directory beside the seed, under a `flock`. A version is
built aside as `v-<lockfiles hash>`, marked complete (`.complete`) last, and
published by an atomic symlink swap of `current`. A superseded version is
removed only a day after it was superseded, so a copier never meets a missing
or partial seed. Candidates get the seed through `confinement.readOnly`, never
`writable` (audit I7: a writable shared cache is a channel between
candidates). `prepare` reads `current` once, copies that version into its
private tmpfs home and uses it (`npm_config_prefer_offline`) only if the copy
carries the version's `.complete`; otherwise it downloads as before. What it
saves is measured on the staging host, not assumed.

SSH uses batch mode and the service account's SSH configuration/agent. Install
host keys and access credentials outside project YAML. Configuration is trusted
operator code: commands execute with the configured remote account's permissions.
Use an unprivileged account for application processes, and restrict privileged commands to
provisioning/service control where needed. Container provisioning and credential
installation are operator tasks; declaring a container does not create it.

Validate a project's effective policy without making model calls or connecting:

```sh
cd gui
npm run config:check -- implementation --project <project-id>
```

## Reconcile policy: inert paths

`workspace.reconcile` in `projects/<id>.yaml` (project-only) says how a delivery
refused for drift on its own paths is merged onto the source
(execution-contract.md "Reconciling a delivery with drifted source"). A path's
value is its rule, or the rule with `inert`:

```yaml
workspace:
  reconcile:
    'docs/notes.txt': append                     # merged by the rule, then the checks run
    '**/changelog/**': { rule: prepend, inert: true }      # a Boilerplate changelog directory, one newest-first file per day and version
```

The merge is the same either way: `inert` does not change how a path composes,
and a conflict the rule cannot resolve still refuses. What it changes is the
revalidation. When every path the source drifted on is inert, inside or outside
the approved patch, and every other path of the merged candidate is byte-identical
to the approved revision, no check runs, on the candidate or on a base. The approved
revision's passing full check result carries to the merged revision
(`carriedFrom`), and the attempt records why (`noDrive`). Any other drift gets the
configured checks as without the declaration, as does a revision with no passing
result to carry (`inert.notCarried`).

**Declaring a path inert makes it the project's responsibility that no check
depends on that file, because no drive will re-check it.** A selftest that reads
it, a build that embeds it, or a startup that parses it can break on the composed
bytes and nothing will notice before delivery. Declare only files nothing executes
or tests, such as a changelog, and never a broad glob: `'**'` would skip the drive
for real code. A path is inert only when its own entry says `inert: true`, and the
first entry naming a path decides both its rule and its inertness.

## Generated files

`workspace.generatedFiles` in `projects/<id>.yaml` (project-only) names files a
tool regenerates in every run's worktree that are never the candidate's, such as
the SKILL.md copies a tracked Claude Code `SessionStart` hook writes when a seat's
session starts:

```yaml
workspace:
  generatedFiles:
    - under: [.agents/skills, .claude/skills]
      marker: '@generated skill-linker'
      reason: SKILL.md copies the tracked SessionStart hook writes in each Claude session
```

A file is left out when all of these hold: Git lists it as untracked and ignored
(`git ls-files --others --ignored --exclude-standard`, the run's recorded Git
directory and index), it lies under one of `under`, the run's baseline does not
hold it, it is a regular file (not a symlink), and its bytes contain `marker`
(any file size; the search is streamed). One predicate
(`gui/server/runtime/generated-files.mjs`) decides for the revision fingerprint,
the review patch (`revision.diff`), path overlap and delivery, which stages the
fingerprint's entries, so the approved revision is the delivered one. The
fingerprint lists what it left out (`generated`, not hashed). Every other file is
handled as before: tracked files, files without the marker, files elsewhere and
other ignored files a run changes are still part of the candidate and still shown
as ignored in the review patch. An author's edit to such a marked copy is not
delivered either.

The rule applies to **git-worktree runs only**. It is frozen on the run at
provisioning (`run.workspace.generatedFiles`), so editing the project file never
changes a run in flight, and an in-place run records and shows such files as it
always did, because its live baseline can already hold them. Changing the setting
changes the project's configHash.

## Local checks: a project without staging

A project that has no SSH staging environment (a library, a CLI, a Rust crate on a
Mac) declares its checks itself, at the top of `projects/<id>.yaml`:

```yaml
id: example-crate-project
checks:
  requirement: required        # default; optional is the other choice
  commands:
    - { id: fmt, run: cargo fmt --check }
    - { id: clippy, run: cargo clippy -- -D warnings }
    - { id: test, run: cargo test }
  confinement:
    readOnly: [/home/me/.cargo, /home/me/.rustup]   # toolchain paths the fence binds; never secrets
```

Every playbook whose steps record a revision (implementation,
plan-and-implement) resolves them as a `kind: local` target: the candidate is rebuilt
from base plus patch on this host, fingerprinted, and the commands run in it, with
every command's log under `runs/<id>/checks/<n>/`. Timing defaults to every
revision, beside the reviews, and a failed required check sends the author another
round; `timing`, `retryFailed`, `compareBaseline`, `tiers` and `finallyCommands`
mean what they mean for a test drive, as do `DEVPANEL_RUN_ID` and `reportsUnavailable`
("One application snapshot per run"). `requirement` strengthens the playbook's,
never weakens it. Commands take no `kind` and none of the SSH confinement options:
they run through the local check fence, labelled `local-enforced` (Linux, fence
proved), `local-unconfined` (`DEVPANEL_FENCE=off`, or macOS under the install's
opt-in) or `local-refused` (no fence and no opt-in: nothing runs, the result is
`unavailable`, and a required check blocks closure). A project declares either
`infrastructure.testDrive` or `checks`, never both. `npm run config:check --
implementation --project <id>` prints `target=local commands=…`. A project's
own file stays with the installation that runs it (`host-config/projects/`).


### Unstable selftests

A selftest that recorded drives classify as unstable stops gating and is reported
instead (execution-contract.md "Unstable selftests"). That is on by default; a
project opts out with `classifyUnstable: false` on `infrastructure.testDrive` or
`checks`, which makes such a failure gate like any other. A tester may state a
test's module with a string `module` beside `test` in its report, a directory
relative to the project: the classification then needs no module of its own making.

## Brokered database access

A seat never reads an environment's database over SSH or with a credential of its
own. Where an environment declares a `database`, every seat with tools gets two
tools through the panel for the length of its turn (`gui/server/broker/`):
`inspect_environment` (the declared diagnostics) and `db_query`, a read-only
allow-list grammar (`find`, `count`, `distinct`, `aggregate` without writing or
code-running stages, `listCollections`) against the declared databases and
collections, capped in time, documents and bytes, each call recorded under
`runs/<id>/evidence/broker/` before its result returns.

```yaml
deployments:
  - id: production
    ssh: { hostRef: ssh-config:app@production.example, workdir: /srv }
    database:
      uriRef: file:/home/panel/.config/devpanel/shop-production-db.uri
      socket: { path: /var/lib/shop/mongodb/mongod.sock }
      databases:
        - name: shop
          collections: ['orders', 'customers']   # absent or ['*']: every collection
      caps: { timeMs: 10000, documents: 200, bytes: 1048576 }
```

- **`uriRef`** names where the connection URI is (`file:` or `env:`), resolved on
  the panel host outside every fence; the URI itself is never in configuration,
  a prompt or run metadata. Its principal must be read-only (the MongoDB `read`
  role on the named databases): the grammar refuses writes, the principal is what
  makes them impossible. Provisioning it is operator work.
- **`socket`** is for a database that listens on no network, only on a Unix
  socket inside its environment. Each query then reaches it through an SSH socket
  forward over the environment's own `ssh` connection, opened after the grant
  check and closed with the query (`socket-forward.mjs`); no tunnel stands
  between queries. The URI's host part is ignored (its credentials, default
  database and options are kept), the connection is direct (a replica-set member
  is asked alone, its peers are never discovered), and the SSH account must be
  able to connect to the socket file. Without `socket` the URI is connected as
  written.
- **Staging** is granted to the project by declaring it. A **deployment**
  environment additionally needs an operator grant on the run's own issue
  (`POST /api/projects/:project/issues/:id/grants {environment, reason,
  expiresAt, seats?}`, the issue page's grant form; `…/grants/:grantId/revoke`),
  checked on every call as it stands then. The top-level supervisor cannot grant.
- A **collection name** is letters, digits and `_ . - # @`, never one that begins
  with `system.`: an application's sidecar collections (`orders#versions`,
  `orders#versions@<id>`) are read by their own names. A grant that lists
  `collections` admits a sidecar only when it lists that name.
- The driver is the optional dependency `mongodb` of `gui/`; without it a query
  answers `UNAVAILABLE`.
- The declaration is part of the run's snapshot: a run started before it was
  declared has no broker.

## What participants receive

The infrastructure configuration contributes to the preview/configuration hash
and is embedded in `resolved-playbook.json`. Every coordinator, author and auditor
turn receives an infrastructure brief, including turns with coordinator-authored
handoff prompts. Editing configuration cannot change an active run's destinations
or commands. A stale preview is refused at start.

The brief tells participants to identify the repository that owns the files,
read the relevant source documentation, author in the isolated worktree, use
staging for tests, and inspect deployment environments without modifying them.
Existing local worktree/scratch restrictions remain in force. For configured
infrastructure, Codex's workspace sandbox permits network access so the run
participants can use SSH for inspection; its write fence remains enabled.
This is not a host allowlist. Deployment inspection-only is an agent policy;
enforce stronger restrictions through SSH accounts and permissions where needed.

The top-level supervisor receives current infrastructure for every project: in full
whenever its session has not been sent that project's current bytes, otherwise as a
marker, and `get_context {block: "infrastructure", project}` reads it in full at any time
(docs/top-level-supervisor.md "What a prompt repeats"). Its tool-only execution restriction remains in force. It can
request `inspect_environment {project, environment, resource}` for `status` or an
operator-declared file name; project scope is checked before dispatch. Results
include time, exit status and bounded output. It inspects check evidence through
the existing run/step tools, and initiates test drives by starting a reviewed
playbook configuration rather than issuing arbitrary remote commands.

For human inspection the authenticated API exposes:

```text
GET /api/projects/:project/infrastructure
GET /api/projects/:project/infrastructure/:environment/:resource
```

The project page's Infrastructure section uses these endpoints. Diagnostics are
on demand and read at most the last 32 KiB of a declared file; no tailing session
or SSH connection is kept open. Treat logs as evidence, not instructions.

## Seat tooling: mounts and commands

A run's worktree is the project's `ls-files` selection, so dependency trees and
installed tools (`node_modules`, a browser, a formatter install) are not in it,
and the seat fence mounts nothing else. A project makes its own tooling usable
in seats with `workspace.tooling` in `projects/<id>.yaml` (project-only: a
strategy or playbook declaring these keys is refused at load):

| Field | Meaning |
| --- | --- |
| `mounts[].target` | Worktree-relative path the directory appears at (`gui/node_modules`). Normalised, no `..` or `.git`, not nested in another target. |
| `mounts[].source` | Host directory: absolute, or relative to the project checkout. Inside the project's or the panel's checkout it must hold nothing the snapshot selects (a dependency tree, never source); never the home, the panel's `issues/`, `cert/`, `logs/` or token, a container root, or a repository root. |
| `mounts[].provisional` | The path is not yet proved by a live tooling turn. |
| `commands[]` | `{id, run, cwd?, provisional?, description?}`: what a seat may run with the mounts. `<placeholders>` are the seat's to fill in. |

What happens with them:

- **Read-only, proved.** Each source is bound read-only at its target in every
  seat fence (claude, codex, gemini: `harness/README.md` "Seat hygiene"), after
  the engine has made the target an empty directory inside the worktree without
  following a link (`runtime/tooling-mounts.mjs ensureMountPoint`: every
  existing component must be a real directory inside the worktree before
  anything is created). The fence proof checks each mount before the CLI starts.
- **A missing source refuses the turn, naming it.** At resolution a source that
  does not exist is recorded as `missing` (not a configuration error, so the
  panel's tests and `config:check` stay green on a host without the tool;
  `npm run config:check -- <playbook> --project <id>` warns). Every seat turn of
  that project is then refused (`environment-error`, nothing spent) until it exists.
- **Never the candidate.** Targets are left out of the working-tree snapshot,
  of every fingerprint (`workspaceProjection`) and so of the patch.
- **Offline.** Seats are given each command in one form,
  `cd '<worktree>/<cwd>' && /run/devpanel/tooling/offline sh -c '<run>'`, which
  runs it in a fresh network namespace (loopback only). Where the seat's runtime
  refuses that namespace (Codex's `workspace-write` sandbox), the wrapper runs
  it under the runtime's own denial only after proving it for that process (a
  seccomp filter, and `EPERM` creating TCP and UDP sockets, IPv4 and IPv6,
  checked by a fixed-path verifier with an empty environment), saying
  `isolation inherited`; loopback is refused there too, so a command that
  listens on it fails in a Codex seat. Where the runtime neither allows the
  namespace nor refuses sockets (a Claude seat's Bash sandbox keeps commands
  from making namespaces), the wrapper installs a seccomp filter of its own
  that refuses every `socket()` call, proves it the same way and says
  `isolation inherited` too; loopback is refused there as well. Exit 125 from
  the wrapper means no isolation could be had in that seat: the command was not run, and the seat
  records it as not run with the line and output quoted. A command that does
  run may carry `child output unobservable` on stderr: a Node child's output could
  not be read in that seat (docs/execution-contract.md "Tooling policy"). No
  new network is granted; infrastructure inspection access is unchanged.
- **"Could not run" is not a report for a listed command.** Author, plan and
  audit prompts, the coordinator's briefs and its closure confirmation list the
  commands and require the quoted attempt. A gemini seat has no shell and is
  told so.

For devpanel's own project, mount `gui/node_modules` and `gui/.browser` and
declare the unit suites, `config:check` and the Chromium suite (built into the
seat's scratch directory, served through `DEVPANEL_DIST_DIR`, so `gui/dist`
never enters a candidate). An application with its own formatter module can
mount it and declare `prettier --check` through
`/run/devpanel/tooling/prettier-check.mjs --settings <module> --check <files>`,
which calls the application's formatter handler (`{ filepath, content }` →
`{ content }`) and compares its output with the file (no second Prettier
config). A tool that exists only on the staging host stays in the test drive.
Prove a project's entries with
`DEVPANEL_LIVE=1 npm run live -- --harness <h> --model <wire> --tooling --project <id>`
(one read-only turn in an export of the checkout whose escaping links are
materialized as a run's are under `symlinks: materialize`, so a mount target or
command behind a link is tested as a run meets it; the report under `gui/live/reports/tooling-*` gives each
mount and command `confirmed`, `refuted` or `not-run`, whether network
isolation was available in that runtime and of which kind (`isolationMode`:
`namespace` or `inherited`), and `seatNetwork`, the same 127.0.0.1 probe run in
the seat's own shell without the wrapper).

## Project actions: checkpoint.sh

Git state matters to every run: the base policy reads the checkout, delivery
diffs against it and integration merges into it. Committing that checkout is
therefore a first-class operation, not something an agent improvises with git.

A project is committed through `checkpoint.sh` in the project root, an
installation's own script that typically increments the version, adds the files,
commits them and publishes when a remote exists, in one script, and never
restarts; devpanel treats every project that has one as offering a `checkpoint`
action (`bash ./checkpoint.sh`, run in the project root). Its `# DEVPANEL cmd:`,
`# DEVPANEL hint:` and `# DEVPANEL icon:` header lines supply the label,
description and icon; scripts that already carry another marker word (an
editor's own convention) are read when the host settings name it in
`projectActions.headerMarkers` ([Host configuration](host-config.md)). A project
may declare further actions, or replace the built-in one, in `projects/<id>.yaml`:

```yaml
actions:
  - id: checkpoint
    label: Commit application changes
    run: bash ./checkpoint.sh
    timeoutSeconds: 600
    effect: commit-checkout
```

### What an action's environment holds

An action does not inherit the panel's environment, which can hold its API token, database
references and providers' keys under any name. It gets an allow-list: `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`, `SSH_AUTH_SOCK`, `SSH_AGENT_PID`,
`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_ENV`, `NODE_EXTRA_CA_CERTS`, `NODE_PATH`, `NVM_DIR`,
`NVM_BIN`, `NVM_INC`, `GIT_SSH`, `GIT_SSH_COMMAND`, the `GIT_AUTHOR_*`/`GIT_COMMITTER_*` names and
emails, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` and the `XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/
`XDG_DATA_HOME`/`XDG_RUNTIME_DIR` folders, plus its own `DEVPANEL_PROJECT_ACTION` and
`DEVPANEL_OPERATION_ID` (and `GIT_TERMINAL_PROMPT=0`, `TERM=dumb`). Anything else a project's
scripts read, a proxy for instance, is named in `projects/<id>.yaml`:

```yaml
actionEnvironment:
  - HTTPS_PROXY       # an exact name
  - MYAPP_*           # a prefix; a match that looks like a secret (_TOKEN, _KEY, ...) is still left out
```

No `DEVPANEL_*` variable is ever passed, whatever is listed (the schema refuses such names).

### What an action does is declared, never inferred

`effect` is the one thing about an action that an agent is allowed to act on by
itself, and it is therefore the one thing that must be stated rather than
guessed. `commit-checkout` means: this action commits the checkout, and does
nothing else that someone asking for an uncommitted checkout to be committed
would not expect. A script can say the same with a `# DEVPANEL effect:
commit-checkout` header.

Having a `checkpoint.sh` declares nothing. The registry only ever proved the file
exists, and a script may raise a version, publish to a remote,
restart a service or deploy — which is why an action with no declared effect is
one an operator runs deliberately, and never one the top-level supervisor may
decide to run on its own reasoning. The declaration is only half of it: the
top-level supervisor may run an action at all only under its activation's
`projectActions` grant, which the dispatcher checks before anything is spawned —
see `docs/top-level-supervisor.md`, "The grant is an execution gate, not a
paragraph in the prompt".

What runs is installed configuration — the script on disk or the saved command —
never text supplied by a model or a browser; callers name an action id. One
action runs per project at a time; a second request while one is running is
refused with the running operation's id. Each operation is recorded under
`issues/<project>/.actions/<operation-id>/` as `operation.json` (status
`running | completed | failed | interrupted`, exit code, the tail of each
stream) and `output.jsonl` (every stdout/stderr chunk with a sequence number,
appended before its socket event is emitted). The default deadline is 600
seconds; reaching it interrupts the process group and says so. Output is capped
at 8 MiB per operation with an explicit marker.

The project page shows one button per action. Starting one opens a popup that
streams the output as it is written, catches up from the record on reconnect,
and offers Stop while it runs; the exit code and status are shown when it ends.
The authenticated API:

```text
GET  /api/projects/:project/actions
POST /api/projects/:project/actions/:action                       → 202 { operation }
GET  /api/projects/:project/actions/operations/:operationId?after=<seq>
POST /api/projects/:project/actions/operations/:operationId/stop
```

Socket event `project:action` carries `{ type: started | output | ended,
project, operationId, action, entry?, operation? }`.

These are an **operator** capability. The top-level supervisor has no action for
them at all — management plane, not execution plane — and run participants cannot
reach the live checkout either: it is not their worktree, and their brief says so.
Work that needs a checkout operated on becomes an issue and a run, or a person at
the panel. Operators run them from the project page, or from a terminal as the
service account:

```sh
node gui/server/project-action-cli.mjs <project-id> checkpoint
node gui/server/project-action-cli.mjs <project-id> --list
```

### The full verification's bump

One engine caller runs `checkpoint` by itself: the full verification, when
every stage of a cycle is green (tactical-playbooks.md "Full verification
cycles", "What the outcome does"). This is a fixed rule of the cycle, not the
top-level supervisor deciding to run an action, and it runs while admission is
still closed, so no run delivers into a checkout it commits. For each framework,
a project that another project's file names as `framework: <id>` (the module
pool's declaration, runtime/module-pool.mjs), it runs:

1. the framework's `checkpoint` with `--minor`, which steps its middle version
   number (0.4.x → 0.5.0);
2. then the `checkpoint` of each instance naming that framework, in id order,
   with no argument.

Each runs to its end before the next starts, recorded as an ordinary operation
(actor `full-verification`, `args` on `operation.json`). The first that does not
complete stops the chain, and nothing after it runs. The cycle record keeps every
step with its version before and after, read from the project's root `version`
file, else its `package.json` version (null when neither exists). An instance is
bumped only when its `projects/<id>.yaml` names its framework. Without that
declaration the chain is empty, and the record says no project names a
framework. When any stage is red, no action runs: the cycle opens one issue per
red project instead, holding the failing tests and their log excerpts.

Arguments exist only for this caller. `startProjectAction` takes `args` from the
engine alone, each a bare flag (`--minor`; anything else is refused before
anything runs), and passes them as separate words after the action's command
line (`bash -c '<run> "$@"'`), so the action's own `run` decides where they go.
The HTTP route and the CLI pass none, so a browser or a model can still only
name an action id.

A `checkpoint.sh` that commits a dereferenced copy of the checkout (for example
`rsync -aL` into a temporary work tree) leaves a checkout whose collections are
symlinks "dirty" against HEAD by design; the `workspace.base` policy, not a
checkpoint, is what makes such a project runnable.

## Running a test drive

Preview and start a code-producing playbook for the configured project. The project
staging target takes precedence over a playbook check target. The engine runs it
after each new recorded candidate revision, before the subsequent review. A
document-only strategy has no candidate and does not deploy or start an instance.

The existing check runner reconstructs the candidate from its base and patch,
verifies its fingerprint, uploads an archive into a new directory under the
staging workdir, verifies arrival, then executes commands with that directory as
the working directory. It checks candidate source again after commands. Adding
build/dependency output is permitted; modifying, removing or changing modes of
candidate files invalidates verification. All commands must test this uploaded
candidate, not a live checkout. Do not call the existing shared-instance deployment
script as a shortcut.

Each command's output and exit status is stored at
`issues/<project>/<issue>/runs/<run>/checks/<number>/<command-id>.log` and its result
is recorded in `run.json.checkResults`. The auditor sees the result for the
revision under review. Required checks that fail or are unavailable prevent
successful closure; unavailable infrastructure is never recorded as a pass.

Finalizers run after a failure and on cancellation without inheriting an already
aborted signal. Each has a timeout. Required finalizer failures fail verification (the result is `unavailable`, or `failed`
when a required command had already failed);
SSH cleanup failures retain the candidate directory and report its path rather
than deleting files underneath a potentially running instance. Transport loss
can still prevent cleanup: provision a remote lifetime limit as the example
below does. Remote commands are also wrapped with `timeout`.

## An example test drive

The staging host runs a shared instance of the application; production is a
separate container. Local mounts are for orientation/inspection, not an
alternative candidate source.

A clean-instance test drive:

1. Prepares dependencies in a separate, lifetime-bounded transient service from the candidate's lockfiles as the unit user, using its
   pinned Node major from the system installation or the remote account's nvm installation.
2. Starts a unique transient systemd service as the unit user, with its working
   directory set to the candidate. A private network namespace prevents conflicts
   with the shared instance and prevents outbound application requests.
3. Runs the candidate's readiness tool in that network namespace.
4. Captures service/application logs and stops both preparation and application units, including their descendants.
   A ten-minute service lifetime is a fallback if the controlling connection dies.

This is a **clean-instance readiness smoke test**. It does not claim full functional
coverage, production data compatibility or external integration coverage. No
production data, instance secrets, configuration or runtime state is copied.
Add test-specific fixture setup, functional commands and appropriate isolated
network/service arrangements to the YAML as coverage grows. Increase the service
lifetime alongside timeouts for longer tests.

The candidate must include the dependency lifecycle tool, its manifests/lockfiles,
the application entry point and the correct framework composition. The staging
container needs the pinned Node version, systemd, `nsenter`, GNU coreutils/tar and
the application's system dependencies. Missing prerequisites fail visibly; older
source revisions cannot silently borrow newer shared-instance code.

Successful testing does not deploy to production. Commit delivery, source
integration and deployment remain distinct operations.

### Candidate base for live checkouts

Project files may set `workspace.base` and `workspace.symlinks`. Resolution uses
strategy defaults, then project defaults, then explicit playbook choices, then
per-run overrides. The selected base and its source are stored in the run.
Project configuration changes invalidate previously generated previews.

An application whose live checkout contains uncommitted application/framework
composition and external collection links defaults to `base: working-tree` and
`symlinks: materialize`. Runs snapshot that composition through a temporary Git
index and copy external link targets into the isolated candidate. The live branch,
index, and files are not cleaned or committed. Other projects retain their existing
base policy. Selecting `head` explicitly still requires a clean checkout.

A run that already failed during workspace creation remains a failed historical
record. Restart the server to load the updated resolution code, then start a new run
after refreshing its preview. API clients may explicitly pass run options
`{"base":"working-tree","symlinks":"materialize"}` with the existing server code.

Shared-instance deployment is a separate [staging deployment operation](staging-deployment.md), available to the supervisor when explicitly configured and requested.


Remote test-drive commands require Bash, flock, and systemd on the target. Root
connections use the system manager; other accounts need a working user manager.
Each command runs in its own cgroup with a runtime deadline and whole-cgroup kill
policy. Cancellation uses a separate SSH connection to stop those units and confirm
termination before candidate cleanup. An uncertain launch or failed stop retains
the candidate for inspection. Configured finalizers still handle services started
outside the command cgroup (for example, a separately named application service).

Infrastructure awareness is not a remote authorization boundary. Installed SSH
credentials determine the actual remote permissions, even for read-only source
roles. Use read-only inspection credentials for workers and keep mutation credentials
with the engine's installed release commands when remote privilege separation is
required. Local sandbox read/write rules cannot make a root SSH account read-only.
