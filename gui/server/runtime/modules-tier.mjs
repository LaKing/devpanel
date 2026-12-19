import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'
import { isSelftestReport, readReport, selftestEntries, selftestReport, selftestStates } from './baseline-failures.mjs'
import { shellQuote } from './ssh.mjs'
import { withInstance } from './instance-drive.mjs'

/*
 * The modules tier (docs/project-infrastructure.md "The modules tier",
 * execution-contract.md "The modules tier"): the per-revision check of coding
 * playbooks on a Boilerplate project. A module is `<collection>/<module>/`
 * (a collection is a declared top-level directory); every other path is core.
 * What a revision affects is read off its fingerprint's entries, and each
 * module's checksum off the same entries (and the base's off the run's
 * baseline), so both stand under the fingerprint's own rule and excludes.
 */

const sha256 = (text) => 'sha256:' + crypto.createHash('sha256').update(text).digest('hex')

/** A matcher for the declared collection names (`*` matches any run of characters). */
export function collectionMatcher (collections = []) {
  const patterns = collections.map((c) => new RegExp('^' + c.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'))
  return (name) => patterns.some((p) => p.test(name))
}

/** The module a path belongs to (`<collection>/<module>`), or null for a core path. */
export function moduleOf (rel, collections) {
  const isCollection = typeof collections === 'function' ? collections : collectionMatcher(collections)
  const parts = rel.split('/')
  return parts.length >= 3 && isCollection(parts[0]) ? `${parts[0]}/${parts[1]}` : null
}

/** A revision's files as checksums read them: every present entry of its fingerprint. */
export const revisionFiles = (entries) => (entries ?? []).filter((e) => e.status !== 'deleted' && e.contentHash).map((e) => ({ path: e.path, mode: e.mode ?? '', contentHash: e.contentHash }))

/** The base's files, from the run's baseline (path -> contentHash, with `.modes`). */
export const baseFiles = (baseline) => [...(baseline ?? new Map())].map(([p, contentHash]) => ({ path: p, mode: baseline.modes?.get(p) ?? '', contentHash }))

/** Each module's sha256 over its files' path, mode and content hash, in path order. */
export function moduleChecksums (files, collections) {
  const isCollection = collectionMatcher(collections)
  const lines = new Map()
  for (const f of files) {
    const module = moduleOf(f.path, isCollection)
    if (!module) continue
    if (!lines.has(module)) lines.set(module, [])
    lines.get(module).push([f.path, f.mode, f.contentHash].join('\0'))
  }
  return Object.fromEntries([...lines].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([module, l]) => [module, sha256(l.sort().join('\n'))]))
}

/** The modules whose checksum differs between two sets, or that only one of them has. */
export function changedModules (before, after) {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((m) => before?.[m] !== after?.[m]).sort()
}

/**
 * What a revision affects: the triage list ∪ the modules of its changed paths.
 * Changed paths outside every module give core, as their directories (the root
 * as '.'). A changed module the triage did not list is `unlisted`; a listed one
 * the tree does not hold is `notInTree`. Nothing here refuses.
 */
export function affectedModules ({ triage = [], entries = [], collections, checksums = {} }) {
  const isCollection = collectionMatcher(collections)
  const changed = (entries ?? []).filter((e) => e.status && e.status !== 'unchanged')
  const fromPaths = new Set()
  const coreDirs = new Set()
  let corePaths = 0
  for (const e of changed) {
    const module = moduleOf(e.path, isCollection)
    if (module) fromPaths.add(module)
    else { corePaths++; coreDirs.add(path.posix.dirname(e.path)) }
  }
  const listed = [...new Set((triage ?? []).filter((m) => typeof m === 'string' && m.length).map((m) => m.replace(/\/+$/, '')))].sort()
  const paths = [...fromPaths].sort()
  return {
    triage: listed,
    fromPaths: paths,
    modules: [...new Set([...listed, ...paths])].sort(),
    unlisted: paths.filter((m) => !listed.includes(m)),
    notInTree: listed.filter((m) => !(m in checksums)),
    core: corePaths ? { paths: corePaths, dirs: [...coreDirs].sort() } : null
  }
}

/** Why a module is tested, in words, when nothing said which modules depend on the affected ones. */
export const WIDE_REASON = 'the framework did not say which modules depend on the affected ones'

/**
 * A revision's modules under check beyond the affected ones, for a project whose framework stores results
 * (stored-results.mjs): the direct dependents the pool's reader names (`dependencies`, module-hooks.mjs), or,
 * when it names none, every other module of the tree as `extra`, which runs in a drive of its own and blocks
 * only what the revision is shown to have broken (engine/stored-drive.mjs). The edges are looked up, never
 * derived. `checksums` holds the tree's modules.
 */
export function widenAffected (affected, { dependencies = null, checksums = {} }) {
  const affectedOnes = new Set(affected.modules)
  if (dependencies?.state === 'read') {
    const of = new Map()
    for (const { module, dependsOn } of dependencies.list) {
      if (!affectedOnes.has(dependsOn) || affectedOnes.has(module) || !(module in checksums)) continue
      of.set(module, [...new Set([...(of.get(module) ?? []), dependsOn])].sort())
    }
    affected.dependents = { state: 'read', modules: [...of].sort(([a], [b]) => a < b ? -1 : 1).map(([module, on]) => ({ module, of: on })) }
    affected.extra = null
    return affected
  }
  const reason = dependencies?.reason ?? 'no reader is declared'
  affected.dependents = { state: 'not-read', reason, modules: [] }
  const main = new Set(driveFilters({}, affected).map((f) => f.module).filter(Boolean))
  const rest = affected.modules.length ? Object.keys(checksums).filter((m) => !main.has(m)).sort() : []
  affected.extra = rest.length ? { reason: `${WIDE_REASON} (${reason})`, modules: rest } : null
  return affected
}

/** The revision's changed .mjs/.vue files that still exist: what the lint command gets. */
export const lintFiles = (entries) => (entries ?? []).filter((e) => ['added', 'modified'].includes(e.status) && /\.(mjs|vue)$/.test(e.path)).map((e) => e.path).sort()

/** A filter a program might still misread although it arrives as one argument. */
const unusual = (filter) => filter.startsWith('-') || /[\u0000-\u001f\u007f-\u009f]/.test(filter) || filter.length > 200

/**
 * Whether a failed command ended by its own exit: no timeout, no signal, no
 * report that the drive cannot be made, and an exit status a program chooses
 * (1–123). 124 is the remote timeout, 125–127 a command that could not be
 * launched, 128+n a shell's word for a signal, 255 ssh's own. Only a chosen
 * exit is a test's answer; anything else leaves the instance's state in doubt.
 */
export const exitedOnItsOwn = (c) => !c.timedOut && !c.signal && !c.unavailable && Number.isInteger(c.exitCode) && c.exitCode >= 1 && c.exitCode < 124

/** Where a test command's stored-results file goes: filled by the runner, which alone knows the path (stored-results.mjs). */
export const RESULTS_SLOT = '{{results}}'

// What a whole suite is given when the project declares none (examples/host-config fullSuite.test).
const WHOLE_TREE_SECONDS = 3600

/** The limit of a test command over the rest of the tree: the declared whole suite's, else the usual formula, capped. */
export const extraLimit = (modules) => (formula) => modules.instance?.fullSuite?.test?.timeoutSeconds ?? Math.min(formula, WHOLE_TREE_SECONDS)

/** Whether a test or browser template takes every filter in one command (`{{filters}}`) instead of one per command. */
export const takesAllFilters = (command) => typeof command?.run === 'string' && command.run.includes('{{filters}}')

/**
 * The selftest filters a drive runs for what a revision affects, in order: each
 * affected module (with the hook subscribers in this tree, affectedModules.viaHooks, and
 * the direct dependents, affectedModules.dependents, once each), then each core directory (the root gets `rootFilter`, default '.').
 * Empty means the drive runs no test command. modules-coverage.mjs reads coverage
 * before a start through the same function, so the two cannot disagree.
 */
export function driveFilters (m, affected) {
  const modules = new Set([...(affected?.modules ?? []), ...(affected?.viaHooks ?? []).filter((v) => v.inTree).map((v) => v.module)])
  // A module here only because it depends on an affected one has its selftests run, not its browser scenarios.
  const dependents = new Set((affected?.dependents?.modules ?? []).map((d) => d.module).filter((d) => !modules.has(d)))
  return [
    ...[...modules, ...dependents].sort().map((module) => ({ module, filter: module, ...(dependents.has(module) ? { testOnly: true } : {}) })),
    ...(affected?.core?.dirs ?? []).map((dir) => ({ core: dir, filter: dir === '.' ? (m.rootFilter ?? '.') : dir }))
  ]
}

/**
 * The modules under check as people are shown them, before a start and on every drive: each module with its
 * reasons, the core directories, the extra modules with theirs, the subscribers in other projects, where it runs
 * and with which options. `id` names all of it, so two readings are compared by it (scopeDifference).
 */
export function moduleScope ({ target, affected, hooks = null, revision = null, stored = null }) {
  const reasons = new Map()
  const add = (module, reason) => reasons.set(module, [...(reasons.get(module) ?? []), reason])
  for (const m of affected?.triage ?? []) add(m, 'listed by the triage')
  for (const m of affected?.fromPaths ?? []) add(m, 'changed by the revision')
  for (const d of affected?.dependents?.modules ?? []) add(d.module, `direct dependent of ${d.of.join(', ')}`)
  for (const v of (affected?.viaHooks ?? []).filter((x) => x.inTree)) add(v.module, `subscriber of hook ${v.hooks.join(', ')}`)
  const m = target.modules
  const read = hooks?.state ?? 'not-read'
  const scope = {
    revision,
    deployment: [target.ssh?.hostRef ?? target.kind ?? null, m.instance?.root ?? target.projectRoot ?? null].filter(Boolean).join(' '),
    options: { test: m.test.run, ...(m.browser ? { browser: m.browser.run } : {}), ...(affected?.core?.dirs?.includes('.') ? { rootFilter: m.rootFilter ?? '.' } : {}), storedResults: stored?.supported ? stored.mode ?? 'results' : 'not supported', ...(stored?.reason ? { reason: stored.reason } : {}) },
    modules: driveFilters(m, affected).filter((f) => f.module).map((f) => ({ module: f.module, reasons: reasons.get(f.module) ?? ['affected'] })),
    core: affected?.core?.dirs ?? [],
    dependents: affected?.dependents ? { state: affected.dependents.state, ...(affected.dependents.reason ? { reason: affected.dependents.reason } : {}) } : null,
    extra: affected?.extra ? { reason: affected.extra.reason, modules: affected.extra.modules } : null,
    // "none" is said only after a successful reading: an undeclared reader knows nothing of the other projects.
    subscribersElsewhere: { state: read === 'read' ? 'read' : read === 'unavailable' ? 'unavailable' : 'not-read', modules: (affected?.viaHooks ?? []).filter((v) => !v.inTree).map(({ module, project, hooks: on }) => ({ module, project, hooks: on })),
      ...(read === 'undeclared' ? { reason: 'no reader is declared' } : hooks?.reason || hooks?.error ? { reason: hooks.reason ?? hooks.error } : {}) }
  }
  return { id: sha256(JSON.stringify(scope)), ...scope, extra: scope.extra ? { reason: scope.extra.reason, count: scope.extra.modules.length, modules: scope.extra.modules } : null }
}

/** A scope for a reader with little room: the extra modules counted, not listed. */
export const briefScope = (scope) => scope?.extra ? { ...scope, extra: { reason: scope.extra.reason, count: scope.extra.count } } : scope

/** A scope as a start request sends it back (the one its preview showed), checked and cut to what a record keeps; null for anything else. */
export function shownScope (value) {
  const text = (v, max = 400) => typeof v === 'string' ? v.slice(0, max) : null
  const list = (v, map) => Array.isArray(v) ? v.slice(0, 1000).map(map) : []
  if (!value || typeof value !== 'object' || !/^sha256:[0-9a-f]{64}$/.test(value.id ?? '') || !Array.isArray(value.modules)) return null
  return { id: value.id, revision: text(value.revision), deployment: text(value.deployment), options: Object.fromEntries(Object.entries(value.options ?? {}).slice(0, 10).map(([k, v]) => [k.slice(0, 40), text(v)])),
    modules: list(value.modules, (m) => ({ module: text(m?.module), reasons: list(m?.reasons, (r) => text(r)) })).filter((m) => m.module), core: list(value.core, (d) => text(d)).filter(Boolean),
    extra: value.extra && Number.isInteger(value.extra.count) ? { reason: text(value.extra.reason), count: value.extra.count, ...(Array.isArray(value.extra.modules) ? { modules: list(value.extra.modules, (m) => text(m)).filter(Boolean) } : {}) } : null,
    ...(value.subscribersElsewhere && typeof value.subscribersElsewhere === 'object' ? { subscribersElsewhere: { state: text(value.subscribersElsewhere.state, 40), modules: list(value.subscribersElsewhere.modules, (m) => ({ module: text(m?.module), project: text(m?.project) })).filter((m) => m.module) } } : {}) }
}

/** What changed between the scope somebody was shown and the one a drive uses, or null when nothing did. */
export function scopeDifference (before, after) {
  if (!before || !after || before.id === after.id) return null
  const names = (s) => new Set((s.modules ?? []).map((m) => m.module).concat((s.core ?? []).map((d) => `core ${d}`)))
  const [a, b] = [names(before), names(after)]
  const changed = (key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null) ? { [key]: { before: before[key] ?? null, after: after[key] ?? null } } : {}
  const between = (x, y) => ({ added: y.filter((m) => !x.includes(m)), removed: x.filter((m) => !y.includes(m)) })
  const extra = (s) => s.extra?.count ?? 0
  // By name where both sides list them: as many other modules may be different ones.
  const others = (s) => s.extra ? s.extra.modules ?? null : []
  const named = others(before) && others(after) ? between(others(before), others(after)) : null
  const otherModules = extra(before) !== extra(after) || named?.added.length || named?.removed.length
  const [was, is] = [before.subscribersElsewhere, after.subscribersElsewhere]
  const elsewhere = (s) => (s?.modules ?? []).map((m) => `${m.module} (${m.project})`)
  const subscribers = was && is ? { ...between(elsewhere(was), elsewhere(is)), ...(was.state !== is.state ? { state: { before: was.state, after: is.state } } : {}) } : null
  const difference = { added: [...b].filter((x) => !a.has(x)), removed: [...a].filter((x) => !b.has(x)), ...changed('revision'), ...changed('deployment'), ...changed('options'),
    ...(otherModules ? { extra: { before: extra(before), after: extra(after), ...(named ?? {}) } } : {}),
    ...(subscribers && (subscribers.added.length || subscribers.removed.length || subscribers.state) ? { subscribers } : {}) }
  return Object.keys(difference).length === 2 && !difference.added.length && !difference.removed.length ? null : difference
}

/**
 * One drive of the tier for a revision: lint (left out with no files), load,
 * restart, ready, a test per affected module then per core directory (the root
 * gets `rootFilter`, default '.'), a browser run per affected module when the
 * project declares one, then the finalizers. A template holding `{{filters}}`
 * gets ONE command with every filter as an argument of its own (`<id>-1`).
 * Each file and filter is shell-quoted into its template's own word, so whatever
 * bytes a path holds it arrives as one argument and runs nothing; no filter is
 * ever refused.
 *
 * Test and browser commands carry `ownFailureContinues`: the instance is up by
 * then, so one that exits non-zero on its own does not keep the others from
 * running (checks.mjs runCommandSet) and the author hears of every failing
 * module in one round. `failedFirst` (filters that failed in the run's previous
 * drive, failedFilters) moves those to the front, order otherwise kept.
 *
 * A tier that declares `instance` (instance-drive.mjs) is bound to `instanceName`,
 * the caller's instance for this tree: its commands name that instance, and the
 * check runner creates it on the first drive in place of load and restart.
 */
export function modulesDrive (target, { affected, files = [], failedFirst = [], instanceName = null, selection = null, stored = null, testOnly = false, limitSeconds = null }) {
  const m = target.modules
  const fill = (command, placeholder, values) => ({ ...command, run: command.run.replace(`{{${placeholder}}}`, () => values.map(shellQuote).join(' ')) })
  const commands = []
  if (files.length) commands.push(fill(m.lint, 'files', files))
  commands.push(m.load, m.restart, m.ready)
  const declared = selection ? [] : driveFilters(m, affected)
  const first = new Set(failedFirst ?? [])
  const filters = [...declared.filter((f) => first.has(f.filter)), ...declared.filter((f) => !first.has(f.filter))]
  const tests = []
  const expand = (slot, template, list) => {
    if (!list.length) return
    if (takesAllFilters(template)) {
      const id = `${template.id}-1`
      // One command for N filters: its bound is the declared one plus the declared share of each filter.
      const { timeoutSecondsPerFilter: each, ...one } = template
      const formula = (one.timeoutSeconds ?? 900) + (each ?? 0) * list.length
      const bound = limitSeconds && slot === 'test' ? { timeoutSeconds: limitSeconds(formula) } : each ? { timeoutSeconds: formula } : {}
      commands.push({ ...fill({ ...one, id }, 'filters', list.map((f) => f.filter)), ...bound, ownFailureContinues: true })
      tests.push({ id, slot, filters: list.map((f) => f.filter), modules: list.filter((f) => f.module).map((f) => f.module), core: list.filter((f) => f.core).map((f) => f.core) })
      return
    }
    list.forEach((f, i) => {
      const id = `${template.id}-${i + 1}`
      commands.push({ ...fill({ ...template, id }, 'filter', [f.filter]), ownFailureContinues: true })
      tests.push({ id, slot, ...f })
    })
  }
  if (selection) {
    for (const [slot, names] of [['test', selection.tests], ['browser', selection.scenarios]]) {
      if (!names?.length) continue
      const { timeoutSecondsPerFilter, ...command } = m[slot]
      const id = `${command.id}-1`
      commands.push(fill({ ...command, id, run: m.targeted[slot], ...(slot === 'test' ? { report: 'selftest' } : {}), ownFailureContinues: true }, 'tests', names))
      tests.push({ id, slot, names })
    }
  } else {
    // The option goes where the framework's script reads it, right before the modules; the runner names the file (stored-results.mjs).
    expand('test', stored?.mode === 'results' ? { ...m.test, run: m.test.run.replace('{{filters}}', `--results=${RESULTS_SLOT} {{filters}}`) } : m.test, filters)
    if (m.browser && !testOnly) expand('browser', m.browser, filters.filter((f) => f.module && !f.testOnly))
  }
  const ran = filters.filter((f) => first.has(f.filter)).map((f) => f.filter)
  const { tiers, compareBaseline, baselineCache, stored: _stored, stageInstance: _instance, ...rest } = target
  const driven = { ...rest, tier: selection ? 'targeted' : 'modules', commands, ...(m.finallyCommands ? { finallyCommands: m.finallyCommands } : {}), ...(stored ? { stored } : {}) }
  return {
    target: m.instance ? withInstance(driven, m, instanceName) : driven,
    plan: {
      lint: files.length ? { files } : { files: [], skipped: 'no-changed-files' },
      tests,
      ...(!selection && ran.length ? { failedFirst: ran } : {}),
      unusualFilters: selection ? [] : [...new Set(filters.map((f) => f.filter).filter(unusual))]
    }
  }
}

/**
 * The filters whose test or browser command failed in a modules drive: what the
 * run's next drive runs first (kept on the check history, which outlives the
 * revision). A command that took several filters names all of them, since its
 * exit does not say which failed.
 */
export function failedFilters (check) {
  const failed = new Set((check?.commands ?? []).filter((c) => !c.passed).map((c) => c.id))
  return [...new Set((check?.modules?.tests ?? []).filter((t) => failed.has(t.id)).flatMap((t) => t.filters ?? (t.filter ? [t.filter] : [])))]
}

/** What an auditor is told of the revision under review: unlisted modules are told, never refused. */
export function affectedModulesNotice (revision) {
  const a = revision.affectedModules
  const list = (xs) => xs?.length ? xs.map((x) => JSON.stringify(x)).join(', ') : 'none'
  const lines = [`Modules tier, revision ${revision.fingerprint}: changed modules (checksum differs from the base) ${list(revision.modules?.changed)}; affected modules tested (the triage list ∪ the modules of the changed paths) ${list(a.modules)}; core directories ${list(a.core?.dirs)}.`]
  if (a.unlisted?.length) lines.push(`Changed modules the triage did not list: ${list(a.unlisted)} (recorded as affectedModules.unlisted; this refuses nothing — judge whether the change belongs there).`)
  if (revision.hooks?.state === 'read' && revision.hooks.changed?.length) lines.push(`Hook signatures this revision changes: ${list(revision.hooks.changed)}; every subscriber in the module pool is affected and locked (affectedModules.viaHooks): ${(a.viaHooks ?? []).map((v) => `${JSON.stringify(v.module)} (${v.project}; ${v.hooks.join(', ')}; ${v.inTree ? 'tested in this drive' : 'tested in a subscriber drive of its project'})`).join(', ') || 'none'}.`)
  if (a.dependents?.modules?.length) lines.push(`Direct dependents of the affected modules, as the framework names them, tested too: ${a.dependents.modules.map((d) => `${JSON.stringify(d.module)} (of ${d.of.join(', ')})`).join(', ')}.`)
  if (a.extra) lines.push(`Direct dependents were not read (${a.dependents.reason}), so the other ${a.extra.modules.length} modules of the tree run in a drive of their own after the main one; a failure there blocks only when this revision is shown to have caused it.`)
  if (revision.hooks?.state === 'undeclared') lines.push('Hook subscribers, those in other projects of the pool included, were not read: no reader is declared. This does not mean there are none.')
  if (revision.hooks?.state === 'unavailable') lines.push(`The pool's hook reader could not read this revision (${revision.hooks.error}): which subscribers a hook change affects is unknown, so the modules check is unavailable.`)
  if (revision.moduleLocks?.yielded?.length) lines.push(`While waiting for module locks this run gave up its locks on ${list(revision.moduleLocks.yielded)} to break a wait cycle and took them again; another run may have changed them meanwhile.`)
  if (a.notInTree?.length) lines.push(`Listed by the triage but not in this revision's tree: ${list(a.notInTree)} (their filters still ran).`)
  return lines.join(' ')
}

/**
 * Whether a failed modules drive failed in its tests alone: every failed required
 * command is one of the drive's test or browser commands (modulesDrive's
 * `<id>-<n>`) and exited on its own. The same bytes on the same instance answer
 * the same, so the engine returns to the author without a second drive, which
 * would only cost the host another drive. A failed lint, load, restart or ready
 * (or the creation and start of a stage instance),
 * a timeout, a signal, a launch failure or ssh's own exit 255 (exitedOnItsOwn)
 * is not the tests' answer and keeps the retry (`retryFailed`).
 */
export function failedInTests (target, check) {
  const failed = (check?.commands ?? []).filter((c) => c.required !== false && !c.passed)
  return check?.result === 'failed' && failed.length > 0 && failed.every((c) => isTestCommand(target, c.id) && exitedOnItsOwn(c))
}

/** Whether a command id is one of a modules drive's test or browser commands (modulesDrive's `<id>-<n>`). */
export function isTestCommand (target, id) {
  const prefixes = [target?.modules?.test?.id, target?.modules?.browser?.id].filter(Boolean)
  return prefixes.some((p) => typeof id === 'string' && id.startsWith(`${p}-`) && /^\d+$/.test(id.slice(p.length + 1)))
}

/** Check records that count for closure: the full drive, or the modules tier where it is the target. */
export const countsForClosure = (c) => ['full', 'modules'].includes(c?.tier ?? 'full')

/** Whether a check target is the modules tier (declared or not). */
export const isModulesTarget = (target) => target?.tier === 'modules' || Boolean(target?.modules)

/**
 * When a modules tier runs (`testDrive.modules.timing`, or a playbook target's own
 * `timing`): `every-revision` beside the reviews (the default), or `approved`, only on
 * a revision every occupied reviewer approved or whose every substantial finding
 * awaits the check. Null for any other target. What the engine and every report read.
 */
/** Why a Boilerplate project's per-revision modules check cannot run: it declares no testDrive.modules (engine recordUndeclaredModules, the start preview). */
export const undeclaredModulesReason = (project) => `${project ?? 'this project'} declares no testDrive.modules: the modules tier, the per-revision check of coding playbooks on a Boilerplate project, has nothing to run (docs/project-infrastructure.md "The modules tier"). The smoke and full tiers are not run per revision by coding playbooks.`
export const modulesTiming = (target) => isModulesTarget(target) ? (target.modules?.timing ?? target.timing ?? 'every-revision') : null

/**
 * The strategy shapes a modules tier under `timing: approved` can serve (R0–R7,
 * execution-contract.md "The modules tier"). The drive waits for the round's
 * verdict, so that verdict must be one the gate reads: a consensus round with the
 * revision recorded before every reviewer, no guarded or late reviewer, and an
 * `until` that needs approval. Refused at resolution, before anything is spent.
 */
export function approvedModulesShapeErrors (resolved) {
  if (modulesTiming(resolved?.checks?.target) !== 'approved') return []
  const errors = []
  const occupied = (step) => Boolean(step && resolved.participants?.[step.role])
  const reviewer = (step) => step?.output === 'reviewResult' && occupied(step)
  if (resolved.checks.requirement === 'none') errors.push('modules timing: approved needs checks required or optional (R0)')
  let recorded = false
  for (const [index, phase] of (resolved.phases ?? []).entries()) {
    const steps = phase.loop ? phase.loop.steps : [phase.step]
    const recording = steps.filter((s) => s?.recordsRevision === true)
    const at = `phase "${phase.id}"`
    // A step that reviews and records in one turn, in a loop or standalone, would have the engine drive bytes
    // no reviewer approved: its own verdict is on the bytes before them (R2).
    for (const s of steps) if (s?.output === 'reviewResult' && s.recordsRevision === true) errors.push(`${at}, step "${s.id}": a reviewer that also records a revision would have its own unreviewed bytes driven (R2)`)
    if (phase.loop && recording.length) {
      if (phase.loop.consensus !== true) errors.push(`${at}: a loop that records revisions needs consensus: true under modules timing: approved (R1)`)
      const lastRecording = Math.max(...recording.map((s) => steps.indexOf(s)))
      for (const [i, s] of steps.entries()) {
        if (!reviewer(s)) continue
        if (s.recordsRevision !== true && i < lastRecording) errors.push(`${at}, step "${s.id}": a reviewer comes before the step that records the revision (R2)`)
        if (s.when) errors.push(`${at}, step "${s.id}": a reviewer guarded by when cannot decide the drive (R3)`)
      }
      for (const s of steps) if (s.output === 'closureConfirmation') errors.push(`${at}, step "${s.id}": a confirmation inside the recording loop would come before the drive (R4)`)
      const terms = String(phase.loop.until ?? '').split('&&').map((term) => term.trim())
      if (!terms.includes('review.verdict == approved')) errors.push(`${at}: until must require review.verdict == approved, or a round could pass without the drive (R7)`)
      recorded = true
      continue
    }
    if (recorded) for (const s of steps) if (reviewer(s)) errors.push(`${at}, step "${s.id}": a reviewer outside the loop that records the revision decides no drive (R5)`)
    if (!phase.loop && recording.length) {
      const later = (resolved.phases ?? []).slice(index + 1).flatMap((p) => p.loop ? p.loop.steps : [p.step])
      if (later.some(reviewer)) errors.push(`${at}: a standalone step records the revision and a reviewer follows it outside its loop (R6)`)
      recorded = true
    }
  }
  return errors.map((e) => `${e}. Declare modules timing: every-revision, or use a strategy that conforms.`)
}

/** A report's failed tests, each with the module the tester states beside it, if any. */
function failedOf (command, report) {
  const { state, modules } = selftestStates(report)
  // A name the report states more than one module for belongs to all of them (stored-results.mjs statedModules).
  const all = new Map()
  for (const e of selftestEntries(report)) if (e.module) all.set(e.test, new Set([...(all.get(e.test) ?? []), e.module]))
  return [...state].filter(([, s]) => s === 'FAIL').map(([test]) => ({ command, test, ...(modules.has(test) ? { module: modules.get(test) } : {}), ...(all.get(test)?.size > 1 ? { modules: [...all.get(test)].sort() } : {}) }))
}

/**
 * The failed tests a modules drive's selftest reports name, and the reports that
 * could not be read: either blocks the revision (no base to inherit from). The
 * report of a test command that itself failed is read for its names too.
 */
export async function modulesSelftestFailures ({ runDir, target, check }) {
  const failures = []
  const unreadable = []
  const declared = [...(target.commands ?? []), ...(target.finallyCommands ?? [])].filter((c) => isSelftestReport(c.report))
  let read = 0
  let ran = 0   // tests a readable report shows run in this drive: neither skipped nor reused
  for (const { id } of declared) {
    const got = await readReport(runDir, check, id)
    if (got.notRun) continue
    if (got.failed) {
      // A test that exited non-zero on its own still printed its report: the names tell the author
      // which tests failed (and, for a command of several filters, in which module). Best effort:
      // the command's failure already gates, so a report that cannot be read here adds nothing.
      const record = check.commands.find((c) => c.id === id)
      if (!exitedOnItsOwn(record)) continue
      const stdout = await fs.readFile(path.join(runDir, check.dir ?? '', `${id}.stdout`), 'utf8').catch(() => null)
      const report = stdout === null ? null : selftestReport(stdout).report
      if (report) failures.push(...failedOf(id, report))
      continue
    }
    if (!got.report) { unreadable.push({ command: id, error: got.error }); continue }
    read++
    ran += selftestEntries(got.report).filter((e) => !e.suite && ['PASS', 'FAIL'].includes(e.state)).length
    failures.push(...failedOf(id, got.report))
  }
  // What the stored-results answer itself says failed counts, whatever the exit and the report say (stored-results.mjs).
  const stored = check?.stored
  for (const f of stored?.failed ?? []) {
    if (!failures.some((x) => (x.modules ?? [x.module]).includes(f.module) || (f.test && x.test === f.test))) failures.push({ command: `${target.modules.test.id}-1`, test: f.test ?? `${f.module} (stored results)`, module: f.module, fromAnswer: true })
  }
  // Every module reused is proven work only beside tests that ran in this drive: the framework runs its tree-wide ones each time.
  // A report without a test that ran proves nothing either, whatever modules the answer lists.
  if (check?.result === 'passed' && !failures.length && !unreadable.length && stored?.tested && stored.mode !== 'named') {
    const allReused = stored.answer.state === 'valid' && stored.modules > 0 && stored.reused.length === stored.modules && !stored.tests.fresh
    if (allReused) unreadable.push({ command: `${target.modules.test.id}-1`, error: 'every module was reused and no test ran', testedNothing: true, allReused: true })
    else if (read && !ran) unreadable.push({ command: `${target.modules.test.id}-1`, error: 'the selftest report shows no test that ran', testedNothing: true, noTestRan: true })
  }
  // A passing drive must have shown a report: one that ran none, or only failed or skipped
  // collectors, proved no test (the declaration requires a collector, modulesErrors).
  // A declared tier whose drive held no test command tested nothing: no module or core directory was
  // affected (modulesDrive, driveFilters). Said apart from a report the tests did not show (testedNothing).
  const tested = !target.modules?.test || [...(target.commands ?? [])].some((c) => isTestCommand(target, c.id))
  // Under approved timing the one drive of a revision is its closure evidence: a drive that held no test
  // command tested nothing even when a finalizer read a (necessarily empty) report.
  if (!tested && check?.result === 'passed' && modulesTiming(target) === 'approved' && (read || unreadable.length)) {
    unreadable.push({ command: declared.map((c) => c.id).join(', ') || null, error: 'no module or core directory was tested, so no selftest ran', testedNothing: true })
  } else if (!read && !unreadable.length && check?.result === 'passed') {
    unreadable.push(tested
      ? { command: declared.map((c) => c.id).join(', ') || null, error: 'no selftest report was read' }
      : { command: declared.map((c) => c.id).join(', ') || null, error: 'no module or core directory was tested, so no selftest ran and no report was read', testedNothing: true })
  }
  return { failures, unreadable }
}
