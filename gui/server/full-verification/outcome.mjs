// Full verification part: the outcome of a cycle: the checkpoints of a green one with the recheck and the
// comparison after the commit, the issues of a red one, and the flaky notes.
import fs from 'node:fs/promises'
import { poolMembers } from '../runtime/module-pool.mjs'
import { checkoutsOf, followedViews, forgetRef, testedViews } from '../runtime/full-verification-snapshot.mjs'
import { driveIdOf } from './scope.mjs'
import { excerptOf, failureBlock, plural, failureAttachments, redIssueReport } from './report.mjs'
import { changeList, changesSection } from './changes.mjs'

export function outcomePart (fv) {
  // ------------------------------------------------------------ the outcome

  /** Bump or open issues, by the verdict; recorded as `record.outcome`. Never throws. */
  async function outcome (record) {
    record.state = 'outcome'
    record.outcome = { verdict: record.verdict, committed: false, startedAt: fv.clock.iso(), endedAt: null }
    await fv.write(record).catch(() => {})
    try {
      if (record.verdict === 'green') await bump(record)
      else if (record.verdict === 'red') await openIssues(record)
      else record.outcome.reason = 'no stage was verified: nothing to bump and nothing red'
    } catch (error) {
      record.outcome.error = error.message
    }
    // After the checkpoint chain or the red issues: the flaky tests of every entry not red, never silent.
    await noteFlaky(record).catch((error) => { record.outcome.flakyError = error.message })
    record.outcome.endedAt = fv.clock.iso()
    await fv.write(record).catch(() => {})
  }

  /**
   * Every stage green: each framework's checkpoint with --minor, then each of its instances'
   * checkpoints (poolMembers: the framework first, instances by id), one at a time. The first
   * step that does not complete stops every later one.
   */
  async function bump (record) {
    const result = { chain: [], failed: null, notRun: [], versions: {}, withheld: [], untestedCommitted: [] }
    record.outcome.bump = result
    const projects = fv.activeInputs?.config ?? await fv.projectsConfig()
    const named = [...new Set([...projects.values()].map((p) => p.framework).filter((id) => id && projects.has(id)))].sort()
    // Only a pool the cycle verified is checkpointed: every member in its scope, which holds a pool only when one of its
    // members has a stage this cycle drives (cycleScope); any other pool is outside the freeze and never reaches the action.
    const scope = record.scope ? new Set(record.scope.projects) : null
    const frameworks = scope ? named.filter((f) => poolMembers(f, projects).every((m) => scope.has(m))) : named
    for (const framework of named.filter((f) => !frameworks.includes(f))) result.notVerified = [...(result.notVerified ?? []), { framework, members: poolMembers(framework, projects), reason: 'no member of this pool has a stage this cycle drives, so it is outside the freeze and not checkpointed' }]
    const allSteps = frameworks.flatMap((framework) => poolMembers(framework, projects).map((project, i) => ({ project, framework, args: i === 0 ? ['--minor'] : [] })))
    if (!allSteps.length) { result.reason = named.length ? 'no pool this cycle verified names a framework, so there is nothing to bump' : 'no project names a framework (framework: in projects/<id>.yaml), so there is nothing to bump'; return }
    // Before any checkpoint: every green entry's checkouts snapshotted again and compared with what it tested.
    const green = record.projects.filter((e) => !e.verifiedThrough && e.verdict === 'green')
    for (const entry of green) await fv.bounded(record, `recheck ${entry.project}`, recheck(record, entry))
    await fv.write(record).catch(() => {})
    const checkoutOf = async (project) => {
      const dir = await Promise.resolve().then(() => fv.projectPathOf(project)).catch(() => null)
      return dir ? fs.realpath(dir).catch(() => dir) : null
    }
    const moved = green.filter((e) => ['moved', 'failed'].includes(e.recheck?.state))
    const withheld = new Set()
    for (const framework of frameworks) {
      const members = poolMembers(framework, projects)
      const memberCheckouts = (await Promise.all(members.map(checkoutOf))).filter(Boolean)
      // An entry concerns the pool when it is a member's, or its snapshot read a member's checkout (a framework linked in).
      const concerned = moved.filter((e) => members.includes(e.project) || (e.recheck.checkouts ?? []).some((c) => memberCheckouts.includes(c)))
      if (!concerned.length) continue
      withheld.add(framework)
      result.withheld.push({ framework, members, moved: concerned.map((e) => ({ project: e.project, state: e.recheck.state, ...(e.recheck.error ? { error: e.recheck.error } : {}), checkouts: e.recheck.moved ?? [] })) })
      for (const e of record.projects.filter((x) => members.includes(x.project) && !x.verifiedThrough)) {
        e.commitWithheld = { framework, at: fv.clock.iso() }
        // AC3: a withheld cycle retires only the deliveries whose bytes the tested snapshot held (staging-coverage.mjs covered).
        if (e.coverage) e.coverage.retires = { rule: 'covered-only', reason: 'commit withheld: only the deliveries whose bytes the tested snapshot held are retired; the indeterminate ones keep counting', runIds: (e.coverage.covered ?? []).map((c) => c.runId) }
      }
    }
    const steps = allSteps.filter((s) => !withheld.has(s.framework))
    for (const [i, s] of steps.entries()) {
      // Interrupted meanwhile: nothing further is started (late-cycle-work).
      if (record.interruption) {
        result.notRun = steps.slice(i).map((n) => ({ project: n.project, framework: n.framework, args: n.args }))
        break
      }
      const checkout = await checkoutOf(s.project)
      const step = { project: s.project, framework: s.framework, action: 'checkpoint', args: s.args, status: 'running', versionBefore: await fv.versionOf(s.project).catch(() => null), headBefore: checkout ? await fv.headOf(checkout).catch(() => null) : null, startedAt: fv.clock.iso() }
      result.chain.push(step)
      await fv.write(record).catch(() => {})
      try {
        const operation = await fv.bounded(record, `checkpoint ${s.project}`, fv.runAction({ project: s.project, actionId: 'checkpoint', args: s.args, signal: fv.signalOf(record) }))
        Object.assign(step, { operationId: operation?.id ?? null, status: operation?.status ?? 'failed', exitCode: operation?.exitCode ?? null })
        if (step.status !== 'completed') step.reason = operation?.error ?? (operation?.timedOut ? 'the action reached its deadline' : `the action ended ${step.status}${step.exitCode != null ? ` with exit code ${step.exitCode}` : ''}`)
      } catch (error) {
        Object.assign(step, { status: 'refused', reason: error.message, code: error.status ?? null })
      } finally {
        step.versionAfter = await fv.versionOf(s.project).catch(() => null)
        // However the attempt ended: what it committed, against what was tested (approach (a)); reported, never reverted.
        await afterCommit(record, step, checkout)
      }
      step.endedAt = fv.clock.iso()
      if (step.status !== 'completed') {
        result.failed = { project: s.project, reason: step.reason }
        result.notRun = steps.slice(i + 1).map((n) => ({ project: n.project, framework: n.framework, args: n.args }))
        break
      }
      if (step.versionAfter === step.versionBefore) step.unchanged = true
      result.versions[s.project] = step.versionAfter
    }
    record.outcome.committed = !withheld.size && result.chain.length > 0 && result.chain.length === steps.length && result.chain.every((s) => s.status === 'completed')
    if (withheld.size) record.outcome.commitWithheld = true
  }

  /**
   * The entry's checkouts snapshotted again with the policy that took its snapshot (a ref of its own, removed after)
   * and compared: the same commit, else the same tree, else the changed paths by the checkout owning them. A recheck
   * that cannot be made counts as moved (failed). An entry that took no snapshot has nothing to compare (no-snapshot).
   */
  async function recheck (record, entry) {
    const input = fv.snapshotInputsOf(record)?.get(entry.project)
    const at = fv.clock.iso()
    if (!entry.snapshot?.baseCommit) { entry.recheck = { at, state: 'no-snapshot', reason: 'the entry recorded no snapshot of its own; its commits are still compared with every tested view' }; return }
    if (!input) { entry.recheck = { at, state: 'failed', error: 'how the snapshot was taken is not known in this process' }; return }
    // Only this cycle's own cut of this entry is taken again (cross-cycle-checkpoint-input): anything else counts as moved.
    if (input.runId !== driveIdOf(record.id, entry.project)) { entry.recheck = { at, state: 'failed', error: `the snapshot input is not the one this cycle took for this entry (${input.runId})` }; return }
    const checkouts = await Promise.all(checkoutsOf(input.projectDir, entry.snapshot).map((c) => fs.realpath(c).catch(() => c)))
    let workspace = null
    const runId = `${input.runId}-recheck`
    const signal = fv.signalOf(record)
    try {
      await fs.mkdir(input.root, { recursive: true })
      // Interrupted meanwhile (the outcome's bound): no new cut is begun, and the cut stops at its next Git command (late-cycle-work).
      if (record.interruption || signal?.aborted) throw new fv.CycleInterrupted('interrupted before the recheck snapshot')
      workspace = await fv.provision({ projectPath: input.projectDir, runId, root: input.root, clock: fv.clock, policy: input.policy, signal })
      if (workspace.baseCommit === entry.snapshot.baseCommit) entry.recheck = { at, state: 'unchanged', commit: workspace.baseCommit, checkouts }
      else {
        const diff = await fv.compareSnapshots({ repository: entry.snapshot.repository, from: entry.snapshot.baseCommit, to: workspace.baseCommit, projectDir: input.projectDir, links: entry.snapshot.links ?? [] })
        entry.recheck = diff.sameTree ? { at, state: 'unchanged', headMoved: true, commit: workspace.baseCommit, checkouts } : { at, state: 'moved', commit: workspace.baseCommit, checkouts, moved: diff.moved }
      }
    } catch (error) {
      entry.recheck = { at, state: 'failed', error: error.message, checkouts }
    } finally {
      // Interrupted (the bound passed, admission may be open again): no removal or ref deletion is begun any more, since
      // either writes the repository the cycle no longer holds (late-cycle-work). What is left is named on the entry.
      const stopped = () => Boolean(record.interruption || signal?.aborted)
      if (workspace && stopped()) entry.recheck = { ...entry.recheck, left: { workspace: workspace.path, ref: `refs/devpanel/base/${runId}`, reason: 'the cycle was interrupted; nothing more is written into its repository' } }
      else {
        if (workspace) await Promise.resolve().then(() => fv.releaseWorkspace({ ...workspace, projectPath: input.projectDir })).catch(() => {})
        if (workspace && entry.snapshot.repository && !stopped()) await forgetRef(entry.snapshot.repository, `refs/devpanel/base/${runId}`)
      }
    }
  }

  /**
   * A checkpoint attempt's commit compared with every tested view of its checkout (runtime/full-verification-snapshot.mjs
   * committedBeyond): untested paths are recorded on the step and in outcome.bump.untestedCommitted. A HEAD that cannot
   * be read is recorded as such and counted, never taken as clean.
   */
  async function afterCommit (record, step, checkout, { observedBy = null } = {}) {
    const by = observedBy ? { observedBy } : {}
    try {
      if (!checkout) throw new Error('the project checkout could not be named')
      const head = await fv.headOf(checkout)
      if (step.headBefore && head === step.headBefore) { step.afterCommit = { state: 'no-commit', ...by }; return }
      step.afterCommit = { ...await fv.compareCommit({ checkout, commit: head, headBefore: step.headBefore ?? null, views: [...testedViews(checkout, step.project, record.projects), ...followedViews(checkout, step.project, record.projects)], versionBefore: step.versionBefore ?? null, versionAfter: step.versionAfter ?? null }), ...by }
    } catch (error) {
      step.afterCommit = { state: 'unreadable', error: error.message, ...by }
    }
    const a = step.afterCommit
    if (a.state === 'unreadable' || a.state === 'incomparable' || (a.state === 'compared' && a.untested.total)) {
      const bumpRecord = record.outcome?.bump
      if (bumpRecord) {
        bumpRecord.untestedCommitted = [...(bumpRecord.untestedCommitted ?? []).filter((u) => u.project !== step.project),
          { project: step.project, state: a.state, commit: a.commit ?? null, paths: a.untested?.paths ?? [], total: a.untested?.total ?? null, ...(a.error ? { error: a.error } : {}) }]
      }
    }
  }

  /** An entry's failing tests with their excerpts: after a rerun only the tests that failed again (or whose rerun proved nothing); the flaky ones are named apart. */
  async function failuresOf (entry) {
    const failing = entry.rerun?.state === 'ran'
      ? entry.rerun.tests.filter((t) => t.rerun !== 'passed').map((t) => ({ command: t.command, test: t.test, basis: t.rerun === 'failed' ? 'failed-twice' : 'not-observed',
        message: t.rerun === 'failed' ? `Failed in the whole suite and again alone on the same instance (rerun in ${t.dir}).` : `Failed in the whole suite; its rerun alone proved nothing: ${t.why} (rerun in ${t.dir}).` }))
      : entry.check?.failingTests ?? []
    const out = []
    for (const f of failing) out.push({ ...f, excerpt: await excerptOf({ runDir: entry.runDir, dir: entry.check.dir, command: f.command, test: f.test, commands: entry.check.failedCommands ?? [] }) })
    return out
  }

  /** Any stage red: one new issue per red project, holding that cycle's failing tests, excerpts and run. */
  async function openIssues (record) {
    const out = []
    record.outcome.issues = out
    // The first cycle of a date names its issues by the date; a later one by its id, in the date's place: an issue's
    // id is a slug of the name's beginning (issues.js slugify) and one id opens once a day, so an id at the name's
    // end was cut off and the later cycle's issue was refused as already opened.
    const later = Number(record.id.split('.').pop()) > 1
    // An incomplete entry (declared browser checks with no instance command) is not green either: it gets its issue.
    for (const entry of record.projects.filter((e) => !e.verifiedThrough && ['red', 'incomplete'].includes(e.verdict))) {
      const stage = entry.stage ?? 'configuration'
      const name = `Full verification ${later ? record.id : record.date}: ${entry.project} red on ${stage}`
      const item = { project: entry.project, stage, name, runId: entry.runId ?? null, issueId: null, failingCount: 0, attachments: [] }
      out.push(item)
      try {
        // A derived entry's failures are those of the instance entries it is derived from that are not green, each named with its entry.
        const sources = entry.derived ? record.projects.filter((e) => entry.derived.red.some((r) => r.project === e.project)) : [entry]
        const failures = []
        for (const source of sources) failures.push(...(await failuresOf(source)).map((f) => (entry.derived ? { ...f, from: { project: source.project, driveId: source.driveId ?? null, runId: source.runId ?? null } } : f)))
        const unread = sources.flatMap((source) => (source.check?.unread ?? []).map((u) => (entry.derived ? { ...u, command: `${source.project}: ${u.command}` } : u)))
        const flaky = entry.flaky ?? []
        item.failingCount = failures.length
        if (flaky.length) item.flaky = flaky.map((f) => `${f.command}: ${f.test}`)
        const parts = failures.length || unread.length || flaky.length ? failureAttachments({ name, failures, unread, flaky, maxBytes: fv.maxAttachmentBytes }) : []
        const changes = changesSection(changeList(record), { record, projects: [entry.project, ...(entry.derived?.from ?? []).map((f) => f.project)] })
        const issue = await fv.issues.createIssue(entry.project, {
          input: redIssueReport({ record, entry, name, stage, failures, unread, flaky, parts, changes }),
          openedBy: { user: 'engine', from: { project: entry.project, runId: entry.runId ?? null, via: 'full-verification', cycle: record.id } }
        })
        item.issueId = issue?.id ?? null
        for (const part of parts) {
          try {
            await fv.issues.addStepFile(entry.project, item.issueId, '000', part.name, Buffer.from(part.text, 'utf8'))
            item.attachments.push(part.name)
          } catch (error) {
            item.error = `${item.error ? `${item.error}; ` : ''}${part.name} could not be attached: ${error.message}`
          }
        }
      } catch (error) {
        item.error = `${item.error ? `${item.error}; ` : ''}${error.message}`
      }
      if (item.issueId) fv.issuesChanged?.(entry.project)
      await fv.write(record).catch(() => {})
    }
  }

  /**
   * The flaky tests of every entry that is not red (a red one names them in its issue): a note on the project's open
   * flaky-test issue (openedBy.from.subject 'flaky-tests', open, no disposition), else a new one. Recorded as
   * `record.outcome.flaky`.
   */
  async function noteFlaky (record) {
    const entries = record.projects.filter((e) => !e.verifiedThrough && e.verdict !== 'red' && e.flaky?.length)
    if (!entries.length) return
    const out = []
    record.outcome.flaky = out
    const later = Number(record.id.split('.').pop()) > 1
    for (const entry of entries) {
      const name = `Full verification ${later ? record.id : record.date}: flaky tests in ${entry.project}`
      const item = { project: entry.project, issueId: null, noted: false, tests: entry.flaky.map((f) => `${f.command}: ${f.test}`) }
      out.push(item)
      try {
        const blocks = []
        for (const f of entry.flaky) {
          const excerpt = await excerptOf({ runDir: entry.runDir, dir: entry.check?.dir, command: f.command, test: f.test, commands: entry.check?.failedCommands ?? [] })
          blocks.push(failureBlock({ ...f, basis: 'flaky', message: `Failed in the whole suite, passed when rerun alone on the same instance (rerun in ${f.dir}).`, excerpt }))
        }
        const text = [`# ${name}`, '',
          `The full verification ${record.id} found ${entry.flaky.length} ${plural(entry.flaky.length, 'test', 'tests')} of ${entry.project} that failed in the whole suite on ${entry.stage} and passed when rerun alone on the same instance. They did not make the stage red (the entry reads ${entry.verdict}). Each is recorded in issues/${entry.project}/.selftest-history/ as a failure and a pass on one tree, so the unstable classification sees it.`, '',
          `- Cycle: \`${record.id}\` (record \`issues/.verification/${record.date}/cycle.json\`)`,
          `- Drive: \`${entry.driveId}\` on stage instance \`${entry.instance?.name ?? 'none'}\`; evidence \`${entry.runDir}\``, '',
          `## Flaky tests (${entry.flaky.length})`, '', ...blocks].join('\n')
        const open = (await fv.issues.listIssues(entry.project)).find((i) => i.openedBy?.from?.via === 'full-verification' && i.openedBy.from.subject === 'flaky-tests' && (i.status ?? 'open') === 'open' && !i.disposition && !i.archived)
        if (open) {
          await fv.issues.createEngineNote(entry.project, open.id, { name: 'flaky-tests', text, invocationId: `full-verification:${record.id}:flaky` })
          Object.assign(item, { issueId: open.id, noted: true })
        } else {
          const issue = await fv.issues.createIssue(entry.project, { input: text, openedBy: { user: 'engine', from: { project: entry.project, runId: null, via: 'full-verification', cycle: record.id, subject: 'flaky-tests' } } })
          Object.assign(item, { issueId: issue?.id ?? null, name })
        }
      } catch (error) {
        item.error = error.message
      }
      if (item.issueId) fv.issuesChanged?.(entry.project)
      await fv.write(record).catch(() => {})
    }
  }

  return { outcome, afterCommit }
}
