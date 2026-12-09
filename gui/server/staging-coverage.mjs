import { projectInfrastructure } from './infrastructure.mjs'
import { stagedReleasePassed } from './runtime/run-result.mjs'
import { COVERAGE_BASELINE, DEPLOYMENT_UNPROVEN, holds, before, contentOf, recordedPaths, chainPosts, compare } from './staging-coverage/content.mjs'
import { treeReader, checkoutReader, projectState, retainedSnapshot } from './staging-coverage/readers.mjs'
export { COVERAGE_BASELINE, DEPLOYMENT_UNPROVEN, parsePatchContent, holds, deliveredRun } from './staging-coverage/content.mjs'
export { readTarMembers } from './staging-coverage/readers.mjs'
export { writeRunCoverageNotes, writeDeploymentNotes, resumeCoverageNotes, resumeArchivedCoverageNotes } from './staging-coverage/notes.mjs'

/*
 * What a staging release carried of the runs delivered into a project's
 * development checkout, read from content.
 *
 * A delivery's patch names, per path, the blob before and after it. A Staging
 * run's snapshot is compared with those when the release happens, and the result
 * stays on its record (run.release.coverage). A run is covered when, for every
 * path it changed, the snapshot holds its bytes or those of a later delivery
 * built on them. Recorded order only says which delivery is later, and a release
 * counts only for runs delivered before it started: order can exclude, and only
 * bytes establish coverage.
 *
 * Only a successful staging release clears a run. `deploy_staging` runs opaque saved
 * commands and leaves no shipped bytes to compare, so it names its candidates
 * unproven and changes no list; its checkout reading is information only.
 *
 * The engine starts nothing from this. It supplies the list; the top-level
 * supervisor or an operator cuts the batch (docs/staging-deployment.md).
 *
 * A delivery from before COVERAGE_BASELINE is history: counted in one number, its
 * content never read, named on no record and noted on no issue.
 */

/**
 * Runs no successful staging release covers, with what successful ones named them.
 * A successful release that recorded nothing (older than this, or its reading
 * failed) is read from its retained archive, newest first, and writes nothing.
 */
async function uncovered (state) {
  const covered = new Set()
  const named = new Map()
  const retained = []
  for (const release of state.stagings) {
    if (!stagedReleasePassed(release.run.release, release.run)) continue
    const coverage = release.run.release.coverage
    if (!coverage || coverage.error) { retained.push(release); continue }
    for (const e of coverage.covered ?? []) covered.add(e.runId)
    for (const e of coverage.indeterminate ?? []) if (!named.has(e.runId)) named.set(e.runId, { reason: e.reason, paths: e.paths ?? [] })
  }
  let remaining = state.deliveries.filter((d) => !covered.has(d.runId))
  for (const d of remaining) await contentOf(d)
  for (const release of retained) {
    const candidates = remaining.filter((d) => d.content.entries && before(d, release.run.startedAt))
    if (!candidates.length) continue
    const snapshot = await retainedSnapshot(release, [...new Set(candidates.flatMap((d) => d.content.entries.map((e) => e.path)))])
    if (!snapshot) continue
    for (const d of candidates) {
      if (!(await compare(d, state.deliveries, async (rel) => snapshot.get(rel) ?? null, release.run.startedAt)).paths.length) covered.add(d.runId)
    }
    remaining = remaining.filter((d) => !covered.has(d.runId))
  }
  return { remaining, named }
}

/** What a staging release's snapshot carries, for its run record: read once, as the release happens. */
export async function stagingRunCoverage ({ snapshotPath, snapshotAt, ...project }) {
  const state = await projectState(project)
  const { remaining } = await uncovered(state)
  const record = { basis: 'release-snapshot', covered: [], indeterminate: [], notShipped: [] }
  const read = treeReader(snapshotPath)
  for (const d of remaining) {
    const name = { issueId: d.issueId, runId: d.runId }
    // Delivered after the snapshot was taken: not this release's to speak for.
    if (!before(d, snapshotAt)) { record.notShipped.push(name); continue }
    const indeterminate = (reason, paths = []) => record.indeterminate.push({ ...name, reason, paths, firstNamed: !state.named.has(`${d.runId}\0${reason}`) })
    if (!d.content.entries) { indeterminate(d.content.reason); continue }
    const { paths, superseded } = await compare(d, state.deliveries, read, snapshotAt)
    if (paths.length) indeterminate('snapshot-differs', paths)
    else record.covered.push({ ...name, ...(superseded.length ? { superseded } : {}) })
  }
  return record
}

/**
 * A project's deliveries to its development checkout from COVERAGE_BASELINE on, in delivery
 * order: what the full verification's delivery trigger counts (verification-trigger.mjs).
 */
export async function deliveriesOf (project) {
  const state = await projectState(project)
  return state.deliveries.map((d) => ({ issueId: d.issueId, runId: d.runId, at: d.at ?? null, kind: d.kind, action: d.action }))
}

/**
 * What a full verification cycle's snapshot of the checkout holds of the deliveries it was given
 * (`candidates`, run ids; all of them when null), read like a staging release's snapshot:
 * covered (its bytes, or a later delivery's built on them), indeterminate (unknown content, or
 * the snapshot differs) or notShipped (delivered after the snapshot). No staging release is
 * consulted and nothing is written: the cycle record keeps it (full-verification.mjs).
 *
 * A framework entry derived from its pool instances (full-verification.mjs deriveEntry) has no snapshot of its own:
 * `read` reads its paths through the instances' copies (full-verification-snapshot.mjs viewReader) and
 * `materialized(path)` says whether any copy held a path. A delivery touching a path none held is indeterminate
 * (`not-materialized`, with those paths): nothing tested it, and the delivery trigger never retires it.
 */
export const NOT_MATERIALIZED = 'not-materialized'
export async function cycleSnapshotCoverage ({ snapshotPath, snapshotAt, candidates = null, read: readThrough = null, materialized = null, ...project }) {
  const state = await projectState(project)
  const wanted = candidates ? new Set(candidates) : null
  const record = { basis: readThrough ? 'instance-views' : 'cycle-snapshot', covered: [], indeterminate: [], notShipped: [] }
  const read = readThrough ?? treeReader(snapshotPath)
  for (const d of state.deliveries) {
    if (wanted && !wanted.has(d.runId)) continue
    const name = { issueId: d.issueId, runId: d.runId }
    if (!before(d, snapshotAt)) { record.notShipped.push(name); continue }
    await contentOf(d)
    if (materialized) {
      // Read through copies, materialization is asked first, of every path the delivery is known to touch, its bytes known
      // or not; a delivery whose paths are not known at all cannot show that a copy held them, so it is not retired either.
      const known = d.content.entries?.map((e) => e.path) ?? d.content.paths ?? recordedPaths(d.run)
      const outside = known ? known.filter((p) => !materialized(p)) : []
      if (!known) { record.indeterminate.push({ ...name, reason: NOT_MATERIALIZED, paths: [], pathsUnknown: true, content: d.content.reason }); continue }
      if (outside.length) { record.indeterminate.push({ ...name, reason: NOT_MATERIALIZED, paths: outside, ...(d.content.entries ? {} : { content: d.content.reason }) }); continue }
    }
    if (!d.content.entries) { record.indeterminate.push({ ...name, reason: d.content.reason, paths: [] }); continue }
    const { paths, superseded } = await compare(d, state.deliveries, read, snapshotAt)
    if (paths.length) record.indeterminate.push({ ...name, reason: 'snapshot-differs', paths })
    else record.covered.push({ ...name, ...(superseded.length ? { superseded } : {}) })
  }
  return record
}

/**
 * Which deliveries each commit of a checkout's range carries, read by content as a release's snapshot is read: for the
 * full verification's change list (full-verification.mjs cycleChanges), information only, nothing written.
 *
 * `sources`: the projects whose deliveries can reach this checkout, each with `translate(rel)` from its own paths to the
 * checkout's (null: not in it) and `own` when it is the checkout's own project. `commits`: oldest first, `{sha, parent,
 * paths}`; `readAt(sha)(rel)` what a commit holds at a checkout path. A delivery is carried by a commit when one of its
 * paths that commit changed is new there (neither its bytes nor a later delivery's built on them stood at the parent) and
 * none of its paths that commit changed differs from its bytes or a later delivery's built on them. Unknown content is
 * never carried. `verified` (runId -> cycle id) are the deliveries the previous verification covered.
 *
 * `delivered`: the deliveries since the last verification, delivered after `since` and not after `snapshotAt`, that
 * `verified` does not name: the own project's, and another source's when a commit of the range carries it. `perCommit`:
 * per sha, the runs it carries (`verifiedBy` on one the previous verification covered) and the checkout paths they explain.
 */
export async function commitDeliveries ({ sources, commits, readAt, since = null, snapshotAt = null, verified = new Map() }) {
  const candidates = []
  for (const source of sources) {
    const state = await projectState(source)
    for (const d of state.deliveries) {
      if (snapshotAt && d.at && !before(d, snapshotAt)) continue
      candidates.push({ d, state, source })
    }
  }
  const translated = (source, read) => async (rel) => { const t = source.translate(rel); return t === null ? null : read(t) }
  const perCommit = {}
  const carriedBy = new Map()
  for (const c of commits) {
    const changed = new Set(c.paths)
    const runs = []
    const explained = new Set()
    for (const { d, state, source } of candidates) {
      if (!(await contentOf(d)).entries) continue
      const mine = d.content.entries.filter((e) => { const t = source.translate(e.path); return t !== null && changed.has(t) })
      if (!mine.length) continue
      const { paths } = await compare(d, state.deliveries, translated(source, readAt(c.sha)), null)
      if (paths.some((p) => mine.some((e) => e.path === p))) continue
      const atParent = c.parent ? translated(source, readAt(c.parent)) : async () => null
      let brought = false
      for (const e of mine) {
        const found = await atParent(e.path)
        if (!(await chainPosts(d, e, state.deliveries, null)).some((post) => holds(post, found))) { brought = true; break }
      }
      if (!brought) continue
      runs.push({ project: source.project, issueId: d.issueId, runId: d.runId, ...(verified.has(d.runId) ? { verifiedBy: verified.get(d.runId) } : {}) })
      for (const e of mine) explained.add(source.translate(e.path))
      carriedBy.set(d.runId, [...(carriedBy.get(d.runId) ?? []), c.sha])
    }
    perCommit[c.sha] = { runs, explained: [...explained] }
  }
  const after = (d) => !since || (Boolean(d.at) && Date.parse(d.at) > Date.parse(since))
  const delivered = candidates.filter(({ d, source }) => after(d) && !verified.has(d.runId) && (source.own || carriedBy.has(d.runId)))
    .map(({ d, source }) => ({ project: source.project, issueId: d.issueId, issueName: d.issue?.name ?? null, runId: d.runId, at: d.at ?? null, kind: d.kind, action: d.action, commits: carriedBy.get(d.runId) ?? [] }))
  return { delivered, perCommit }
}

/** Whether the checkout holds a run's bytes now: information, or the live list's test for a hand change. */
async function checkoutHolds (d, deliveries, read) {
  if (!d.content.entries || !read) return { reading: 'unknown', paths: [] }
  const { paths } = await compare(d, deliveries, read, null)
  return { reading: paths.length ? 'differs' : 'held', paths }
}

/**
 * The record of one `deploy_staging`. Every candidate reads indeterminate: the
 * commands are opaque and leave no shipped bytes to compare. The `checkout` field
 * says what the development checkout held around them, and nothing reads it to
 * decide coverage, a list or a batch.
 */
export function deploymentCoverage (project) {
  return {
    async before (startedAt) {
      const state = await projectState(project)
      const { remaining } = await uncovered(state)
      const read = checkoutReader(project.projectPath)
      const indeterminate = []
      for (const d of remaining.filter((c) => before(c, startedAt))) {
        indeterminate.push({
          issueId: d.issueId, runId: d.runId, reason: DEPLOYMENT_UNPROVEN,
          firstNamed: !state.named.has(`${d.runId}\0${DEPLOYMENT_UNPROVEN}`),
          checkout: { before: (await checkoutHolds(d, state.deliveries, read)).reading, after: 'not-read' }
        })
      }
      return { basis: DEPLOYMENT_UNPROVEN, covered: [], indeterminate, checkoutIs: 'information only: what the development checkout held around the commands; it decides nothing' }
    },
    async after (coverage) {
      const state = await projectState(project)
      const read = checkoutReader(project.projectPath)
      for (const entry of coverage.indeterminate) {
        const d = state.deliveries.find((c) => c.runId === entry.runId)
        if (!d) continue
        await contentOf(d)
        entry.checkout.after = (await checkoutHolds(d, state.deliveries, read)).reading
      }
    }
  }
}

/**
 * The pending list of a project, for every project whether or not it can release.
 *
 *   pending        no successful staging release covers it, none named it indeterminate,
 *                  and the checkout holds its bytes: a new release would carry it
 *   indeterminate  its bytes are unknown, a successful staging release could not find
 *                  them, or the checkout no longer holds them; stays until a
 *                  successful staging release's bytes establish it
 *   history        how many deliveries are from before COVERAGE_BASELINE; none is listed
 *
 * A deployment changes neither. batch.ready reads pending only, so a hand-edited
 * path stays visible and cannot prompt batches for ever.
 */
export async function stagingPendingReport ({ root = process.env.DEVPANEL_CONFIG_ROOT, infrastructure = undefined, config = null, ...project }) {
  const infra = infrastructure !== undefined ? infrastructure : await projectInfrastructure(project.project, { root, config }).catch(() => null)
  const configured = {
    stagingRelease: Boolean(infra?.staging?.id && infra?.release?.targets?.[infra.staging.id]),
    sharedDeployment: infra?.stagingDeployment?.enabled === true
  }
  const state = await projectState(project)
  const { remaining, named } = await uncovered(state)
  const read = checkoutReader(project.projectPath ?? null)
  const pending = []
  const indeterminate = []
  for (const d of remaining) {
    const entry = { issueId: d.issueId, runId: d.runId, kind: d.kind, action: d.action, at: d.at, archived: Boolean(d.issue.archived) }
    const red = state.stagings.find(({ run }) => !stagedReleasePassed(run.release, run) && [...(run.release.coverage?.covered ?? []), ...(run.release.coverage?.indeterminate ?? [])].some((e) => e.runId === d.runId))
    if (red) entry.lastAttempt = { issueId: red.issue.id, runId: red.run.runId, status: red.run.release.status }
    const deployed = state.deployments.filter(({ operation }) => operation.coverage?.indeterminate?.some((e) => e.runId === d.runId))
      .sort((a, b) => String(b.operation.startedAt ?? '').localeCompare(String(a.operation.startedAt ?? '')))[0]
    if (deployed) entry.lastDeployment = { issueId: deployed.issue.id, operationId: deployed.operation.id, status: deployed.operation.status }
    if (!d.content.entries) { indeterminate.push({ ...entry, reason: d.content.reason, paths: [] }); continue }
    const paths = d.content.entries.map((e) => e.path)
    if (named.has(d.runId)) { indeterminate.push({ ...entry, reason: named.get(d.runId).reason, paths: named.get(d.runId).paths }); continue }
    const held = await checkoutHolds(d, state.deliveries, read)
    if (held.reading === 'differs') indeterminate.push({ ...entry, reason: 'checkout-differs', paths: held.paths })
    else pending.push({ ...entry, paths })
  }
  const ready = configured.stagingRelease && pending.length > 0 && state.liveRuns.length === 0
  return {
    project: project.project, configured, pending, indeterminate, history: { count: state.history, before: COVERAGE_BASELINE }, liveRuns: state.liveRuns,
    releases: state.stagings.slice(0, 10).map(({ issue, run }) => ({ issueId: issue.id, runId: run.runId, status: run.release.status, passed: stagedReleasePassed(run.release, run),
      covered: run.release.coverage?.covered?.length ?? null, indeterminate: run.release.coverage?.indeterminate?.length ?? null })),
    batch: { ready, reason: ready ? 'pending runs and no delivery in progress' : !configured.stagingRelease ? 'no-staging-release-target' : !pending.length ? 'nothing-pending' : 'delivery-in-progress' }
  }
}
