import { availableParallelism } from 'node:os'
import { orderedReads } from '../runtime/ordered-reads.mjs'
import { before, chainPosts, compare, contentOf, holds, recordedPaths, safe } from './content.mjs'
import { projectState } from './readers.mjs'

// Limit archive extraction across all simultaneous change lists in this process.
// A waiting request takes the released place before a new request can acquire it.
const limit = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)))
let busy = 0
const waiting = []
async function patch (delivery, signal) {
  signal?.throwIfAborted()
  if (busy === limit) await new Promise(resolve => waiting.push(resolve))
  else busy++
  try {
    signal?.throwIfAborted()
    return await contentOf(delivery)
  } finally {
    if (waiting.length) waiting.shift()()
    else busy--
  }
}

// The same delivered path can occur in many commits of one range. Its
// later deliveries are fixed for this reading, unlike the bytes at each
// commit. Keep a separate chain for each delivery and patch entry.
function chainReader (signal) {
  const memo = new Map()
  // A later delivery may be outside the snapshot. Its patch was not among
  // the prefetched ones and must respect the same cap and expiry.
  const content = (delivery) => delivery.content ?? patch(delivery, signal)
  return (delivery, entry, deliveries) => {
    signal?.throwIfAborted()
    if (!memo.has(delivery)) memo.set(delivery, new Map())
    const paths = memo.get(delivery)
    if (!paths.has(entry)) paths.set(entry, chainPosts(delivery, entry, deliveries, null, content))
    return paths.get(entry)
  }
}

// A commit can itself be the parent of the next. Collect both sets of
// names before reading that tree, within a small window. Keep all entries
// of intersecting patches for compare, even those absent from the diff.
async function * preparedCommits (commits, possible, readAt, signal) {
  const width = readAt.prefetch ? 8 : 1
  for (let i = 0; i < commits.length; i += width) {
    signal?.throwIfAborted()
    const targets = new Map()
    const add = (sha, path) => {
      if (path === null) return
      if (!targets.has(sha)) targets.set(sha, new Set())
      targets.get(sha).add(path)
    }
    const group = commits.slice(i, i + width).map(commit => {
      const changed = new Set(commit.paths)
      const rows = []
      for (const { d, state, source } of possible) {
        if (!d.content.entries) continue
        const mine = d.content.entries.filter(e => { const t = source.translate(e.path); return t !== null && changed.has(t) })
        if (!mine.length) continue
        rows.push({ d, state, source, mine })
        if (!readAt.prefetch) continue
        for (const e of d.content.entries) add(commit.sha, source.translate(e.path))
        if (commit.parent) for (const e of mine) add(commit.parent, source.translate(e.path))
      }
      return { commit, rows }
    })
    await orderedReads([...targets], 2, ([sha, paths]) => {
      signal?.throwIfAborted()
      return readAt.prefetch(sha, paths)
    })
    yield * group
  }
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
export async function commitDeliveries ({ sources, commits, readAt, since = null, snapshotAt = null, verified = new Map(), signal }) {
  const posts = chainReader(signal)
  const candidates = []
  for (const source of sources) {
    signal?.throwIfAborted()
    const state = await projectState(source, signal)
    for (const d of state.deliveries) {
      if (snapshotAt && d.at && !before(d, snapshotAt)) continue
      candidates.push({ d, state, source })
    }
  }
  // deliveryRecord lists every changed entry of the revalidated revision.
  // It can rule out a disjoint patch, never establish a match. Keep every
  // delivery in the timeline and later chains, including disjoint ones.
  const touched = new Set(commits.flatMap(c => c.paths))
  const possible = !touched.size ? [] : candidates.filter(({ d, source }) => {
    const paths = recordedPaths(d.run)
    if (d.run.delivery?.revalidated !== true || !Array.isArray(paths) || !paths.length || !paths.every(safe)) return true
    return paths.some(rel => touched.has(source.translate(rel)))
  })
  if (possible.length) {
    // Decompress large bundles first. Size is a scheduling hint only.
    const size = ({ d }) => d.issue.bundle?.unpackedBytes ?? d.issue.bundle?.bytes ?? 0
    const order = [...possible].sort((a, b) => size(b) - size(a))
    await orderedReads(order, limit, ({ d }) => patch(d, signal))
  }
  const translated = (source, read) => async (rel) => {
    signal?.throwIfAborted()
    const t = source.translate(rel)
    return t === null ? null : read(t)
  }
  const perCommit = {}
  const carriedBy = new Map()
  for await (const { commit: c, rows } of preparedCommits(commits, possible, readAt, signal)) {
    signal?.throwIfAborted()
    const runs = []
    const explained = new Set()
    for (const { d, state, source, mine } of rows) {
      signal?.throwIfAborted()
      const { paths } = await compare(d, state.deliveries, translated(source, readAt(c.sha)), null, posts)
      if (paths.some((p) => mine.some((e) => e.path === p))) continue
      const atParent = c.parent ? translated(source, readAt(c.parent)) : async () => null
      let brought = false
      for (const e of mine) {
        const found = await atParent(e.path)
        if (!(await posts(d, e, state.deliveries)).some((post) => holds(post, found))) { brought = true; break }
      }
      if (!brought) continue
      runs.push({ project: source.project, issueId: d.issueId, runId: d.runId, ...(verified.has(d.runId) ? { verifiedBy: verified.get(d.runId) } : {}) })
      for (const e of mine) explained.add(source.translate(e.path))
      carriedBy.set(d.runId, [...(carriedBy.get(d.runId) ?? []), c.sha])
    }
    perCommit[c.sha] = { runs, explained: [...explained] }
  }
  signal?.throwIfAborted()
  const after = (d) => !since || (Boolean(d.at) && Date.parse(d.at) > Date.parse(since))
  const delivered = candidates.filter(({ d, source }) => after(d) && !verified.has(d.runId) && (source.own || carriedBy.has(d.runId)))
    .map(({ d, source }) => ({ project: source.project, issueId: d.issueId, issueName: d.issue?.name ?? null, runId: d.runId, at: d.at ?? null, kind: d.kind, action: d.action, commits: carriedBy.get(d.runId) ?? [] }))
  return { delivered, perCommit }
}
