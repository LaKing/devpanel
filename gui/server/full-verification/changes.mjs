// What changed since the previous cycle: commits, delivered runs, deliveries not covered and uncommitted paths,
// per snapshotted checkout. Information only.
import fs from 'node:fs/promises'
import { systemClock } from '../runtime/clock.mjs'
import { commitDeliveries, COVERAGE_BASELINE } from '../staging-coverage.mjs'
import { CHANGE_PATHS, rangeCommits, readGit, SHOWN_PATHS, stepCommits, treeReader } from '../runtime/full-verification-snapshot.mjs'
import { plural, SHOWN_FAILURES } from './report.mjs'

/** How long the change list may take before the cycle goes on to its outcome without it (`changes.error`). */
export const CHANGES_MS = 120_000

/** What the change list cannot see, stated on every record that holds one (execution-contract.md "Full verification freeze"). */
export const CHANGE_LIMITS = [
  'A commit is read against the previous cycle\'s snapshot HEAD, not its tested tree: hand-made content that was already uncommitted (and so tested) at the previous snapshot reads as by hand once someone commits it.',
  'A delivery from before the previous snapshot that the previous cycle read as indeterminate (not covered) is not listed as delivered; a commit of the range that carries it still names it.',
  'A delivery whose bytes are not on record (mode-only change, landed with hand changes, unreadable patch) is never attributed: its paths read as by hand.'
]

// ------------------------------------------------- what changed since the last verification

export const boundedPaths = (paths, max = CHANGE_PATHS) => ({ paths: paths.slice(0, max), total: paths.length })

const realOf = (p) => fs.realpath(p).catch(() => p)

const inLink = (rel, at) => rel === at || rel.startsWith(`${at}/`)

/**
 * What changed since the last verification in every checkout a cycle snapshotted (`record.changes`; information only):
 * - the range: from the same checkout's `to` in the newest earlier record that has one (a record from before this, its
 *   entry's snapshot.base.headCommit), else every commit since COVERAGE_BASELINE; to the HEAD the snapshot was cut from
 *   (`snapshot-base`), or for a checkout an entry read through a link, its HEAD read right after (`read-after-snapshot`);
 * - each commit with its author and subject, attributed to a cycle checkpoint (an earlier record's chain step), else to
 *   the delivered runs it carries (staging-coverage.mjs commitDeliveries, by content), else by hand; `handPaths` are its
 *   paths no carried delivery explains;
 * - the deliveries since the last verification that it did not cover, and the paths git status listed after the snapshot.
 * `records` are the earlier cycle records, newest first. A checkout that cannot be read is `{checkout, error}`.
 */
export async function cycleChanges ({ record, records, projectPathOf, listIssues, listHomes = null, git: read = readGit, clock = systemClock, signal }) {
  const git = async (args) => { signal?.throwIfAborted(); return read(args) }
  const ownMemo = new Map()
  const ownCheckout = (project) => {
    if (!ownMemo.has(project)) ownMemo.set(project, Promise.resolve().then(() => projectPathOf(project)).then((dir) => (dir ? realOf(dir) : null), () => null))
    return ownMemo.get(project)
  }
  const repos = new Map()
  const repoOf = (checkout) => {
    if (!repos.has(checkout)) repos.set(checkout, { checkout, project: null, readBy: new Set(), to: null, uncommitted: null, error: null, links: [] })
    return repos.get(checkout)
  }
  for (const entry of record.projects ?? []) {
    signal?.throwIfAborted()
    const at = entry.atSnapshot
    if (!at?.checkouts) continue
    const own = await ownCheckout(entry.project)
    for (const c of at.checkouts) {
      const repo = repoOf(await realOf(c.checkout))
      repo.readBy.add(entry.project)
      if (c.error) repo.error ??= c.error
      else repo.uncommitted ??= c.uncommitted ?? null
      if (repo.checkout === own) {
        repo.project = entry.project
        const head = entry.snapshot?.base?.headCommit ?? null
        repo.to = head ? { commit: head, at: entry.snapshotAt ?? at.readAt ?? null, basis: 'snapshot-base' } : c.head ? { commit: c.head, at: at.readAt ?? entry.snapshotAt ?? null, basis: 'read-after-snapshot' } : repo.to
      } else if (!repo.to && c.head) repo.to = { commit: c.head, at: at.readAt ?? entry.snapshotAt ?? null, basis: 'read-after-snapshot' }
    }
    for (const l of entry.snapshot?.links ?? []) {
      if (l.owner) repoOf(await realOf(l.owner)).links.push({ project: entry.project, path: l.path, prefix: l.prefix ?? '' })
    }
  }
  // A checkout no entry owns may still be a project's (a framework read only through its instances' links).
  for (const repo of repos.values()) {
    if (repo.project) continue
    for (const e of record.projects ?? []) if (await ownCheckout(e.project) === repo.checkout) { repo.project = e.project; break }
  }

  const fromOf = async (checkout) => {
    for (const r of records) {
      const covered = new Map((r.projects ?? []).flatMap((e) => (e.coverage?.covered ?? []).map((c) => [c.runId, r.id])))
      const prior = (r.changes?.repositories ?? []).find((x) => x.checkout === checkout && x.range?.to?.commit)
      if (prior) return { commit: prior.range.to.commit, at: prior.range.to.at ?? null, cycleId: r.id, basis: 'previous-cycle', covered }
      for (const e of r.projects ?? []) {
        if (e.snapshot?.base?.headCommit && await ownCheckout(e.project) === checkout) return { commit: e.snapshot.base.headCommit, at: e.snapshotAt ?? null, cycleId: r.id, basis: 'previous-cycle-snapshot', covered }
      }
    }
    return null
  }
  const checkpointsOf = async (checkout) => {
    const out = new Map()
    for (const r of records) {
      for (const step of r.outcome?.bump?.chain ?? []) {
        if (!step.afterCommit?.commit || await ownCheckout(step.project) !== checkout) continue
        for (const sha of await stepCommits({ checkout, headBefore: step.headBefore ?? null, commit: step.afterCommit.commit, git })) if (!out.has(sha)) out.set(sha, { cycleId: r.id, project: step.project })
      }
    }
    return out
  }

  const repositories = []
  for (const repo of [...repos.values()].sort((a, b) => (a.checkout < b.checkout ? -1 : a.checkout > b.checkout ? 1 : 0))) {
    signal?.throwIfAborted()
    const head = { checkout: repo.checkout, project: repo.project, readBy: [...repo.readBy].sort() }
    try {
      if (!repo.to?.commit) throw new Error(repo.error ? `the checkout could not be read after the snapshot: ${repo.error}` : 'no HEAD of this checkout was read at the snapshot')
      const from = await fromOf(repo.checkout)
      const since = from ? from.at : COVERAGE_BASELINE
      const range = await rangeCommits({ checkout: repo.checkout, from: from?.commit ?? null, to: repo.to.commit, since: from ? null : COVERAGE_BASELINE, git })
      const byProject = new Map()
      for (const l of repo.links) byProject.set(l.project, [...(byProject.get(l.project) ?? []), l])
      const sources = [
        ...(repo.project ? [{ project: repo.project, projectPath: repo.checkout, own: true, translate: (rel) => rel }] : []),
        ...[...byProject].filter(([project]) => project !== repo.project).map(([project, links]) => ({
          project, projectPath: null, own: false,
          translate: (rel) => { const l = links.find((x) => inLink(rel, x.path)); return l ? [l.prefix, rel.slice(l.path.length + 1)].filter(Boolean).join('/') : null }
        }))
      ].map((s) => ({ ...s, listIssues, ...(listHomes ? { listHomes } : {}) }))
      const { delivered, perCommit } = await commitDeliveries({ sources, commits: range.commits, readAt: treeReader(repo.checkout, { git }), since, snapshotAt: repo.to.at, verified: from?.covered ?? new Map(), signal })
      const checkpoints = range.commits.length ? await checkpointsOf(repo.checkout) : new Map()
      const list = range.commits.map((c) => {
        const carried = perCommit[c.sha] ?? { runs: [], explained: [] }
        const checkpoint = checkpoints.get(c.sha) ?? null
        return {
          sha: c.sha, parent: c.parent, author: c.author, authoredAt: c.authoredAt, subject: c.subject,
          attribution: checkpoint ? 'cycle-checkpoint' : carried.runs.length ? 'delivered' : 'by-hand',
          ...(checkpoint ? { checkpoint } : {}),
          runs: carried.runs,
          handPaths: boundedPaths(c.paths.filter((p) => !carried.explained.includes(p)))
        }
      })
      repositories.push({
        ...head,
        range: { from: from ? { commit: from.commit, at: from.at, cycleId: from.cycleId } : null, to: repo.to, basis: from ? from.basis : 'since-coverage-baseline', since, fromIsAncestor: range.fromIsAncestor },
        commits: { list, total: range.total },
        deliveries: delivered,
        uncommitted: repo.uncommitted ?? { paths: [], total: 0 }
      })
    } catch (error) {
      signal?.throwIfAborted()
      repositories.push({ ...head, error: error.message })
    }
  }
  signal?.throwIfAborted()
  return { computedAt: clock.iso(), limits: CHANGE_LIMITS, repositories }
}

/**
 * The change list as the API, the page and a red issue show it: `not-computed` (a cycle still running, or a record from
 * before change lists), `failed` with its error, or per repository its sections in this order: the issues delivered, the
 * commits by hand (a delivered commit that also changed paths no delivery explains is one too, `mixed`), the uncommitted
 * paths. A cycle checkpoint is never a commit by hand.
 */
export function changeList (record) {
  const changes = record?.changes
  if (!changes) return { state: 'not-computed' }
  if (changes.error) return { state: 'failed', error: changes.error }
  return {
    state: 'computed', computedAt: changes.computedAt ?? null, limits: changes.limits ?? [],
    repositories: (changes.repositories ?? []).map((r) => {
      const head = { checkout: r.checkout, project: r.project ?? null, readBy: r.readBy ?? [] }
      if (r.error) return { ...head, error: r.error }
      const byHand = (r.commits?.list ?? []).filter((c) => c.attribution === 'by-hand' || (c.attribution === 'delivered' && c.handPaths?.total > 0))
      return {
        ...head, range: r.range, commits: { shown: r.commits?.list?.length ?? 0, total: r.commits?.total ?? 0 },
        sections: [
          { kind: 'delivered', items: r.deliveries ?? [] },
          { kind: 'by-hand', items: byHand.map((c) => ({ sha: c.sha, author: c.author, authoredAt: c.authoredAt, subject: c.subject, handPaths: c.handPaths, ...(c.attribution === 'delivered' ? { mixed: true, runs: c.runs } : {}) })) },
          { kind: 'uncommitted', paths: r.uncommitted?.paths ?? [], total: r.uncommitted?.total ?? 0 }
        ]
      }
    })
  }
}

const short = (sha) => String(sha ?? '').slice(0, 10)

/**
 * The change list of the repositories a red project's snapshot read (`projects`: the entry's, a derived entry's sources
 * too), as its issue quotes it after the failing tests: at most SHOWN_FAILURES issues delivered and commits by hand and
 * SHOWN_PATHS uncommitted paths per repository, the rest named in the record.
 */
export function changesSection (list, { record, projects }) {
  const where = `\`issues/.verification/${record.date}/cycle.json\` (\`changes\`)`
  const lines = ['## Changes since the last verification', '']
  if (list.state === 'not-computed') return [...lines, 'The cycle recorded no change list.', ''].join('\n')
  if (list.state === 'failed') return [...lines, `The change list could not be computed: ${list.error}`, ''].join('\n')
  const repos = list.repositories.filter((r) => projects.includes(r.project) || (r.readBy ?? []).some((p) => projects.includes(p)))
  if (!repos.length) return [...lines, 'No checkout this project\'s snapshot read is in the change list.', ''].join('\n')
  const more = (shown, total) => (total > shown ? [`- … ${total - shown} more in ${where}`] : [])
  for (const r of repos) {
    lines.push(`### \`${r.checkout}\`${r.project ? ` (${r.project})` : ''}`, '')
    if (r.error) { lines.push(`Not read: ${r.error}`, ''); continue }
    const range = r.range ?? {}
    lines.push(range.from ? `Commits \`${short(range.from.commit)}..${short(range.to?.commit)}\`, since cycle ${range.from.cycleId} (${r.commits.total} ${plural(r.commits.total, 'commit', 'commits')}).` : `Commits of \`${short(range.to?.commit)}\` since ${range.since} (no earlier verification of this checkout; ${r.commits.total} ${plural(r.commits.total, 'commit', 'commits')}).`, '')
    const [delivered, byHand, uncommitted] = r.sections
    lines.push(`#### Issues delivered (${delivered.items.length})`, '')
    for (const d of delivered.items.slice(0, SHOWN_FAILURES)) lines.push(`- \`${d.project}/${d.issueId}\`${d.issueName ? ` ${d.issueName}` : ''}: run \`${d.runId}\`, delivered ${d.at ?? 'at an unknown time'}, ${d.commits.length ? `committed in ${d.commits.map((s) => `\`${short(s)}\``).join(', ')}` : 'uncommitted'}`)
    lines.push(...more(Math.min(SHOWN_FAILURES, delivered.items.length), delivered.items.length), ...(delivered.items.length ? [] : ['None.']), '')
    lines.push(`#### Commits by hand (${byHand.items.length})`, '')
    for (const c of byHand.items.slice(0, SHOWN_FAILURES)) lines.push(`- \`${short(c.sha)}\` ${c.author}: ${c.subject}${c.mixed ? ` (also carries ${c.runs.length} delivered ${plural(c.runs.length, 'run', 'runs')}; ${c.handPaths.total} ${plural(c.handPaths.total, 'path', 'paths')} no delivery explains)` : ''}`)
    lines.push(...more(Math.min(SHOWN_FAILURES, byHand.items.length), byHand.items.length), ...(byHand.items.length ? [] : ['None.']), '')
    lines.push(`#### Uncommitted changes (${uncommitted.total})`, '')
    for (const p of uncommitted.paths.slice(0, SHOWN_PATHS)) lines.push(`- \`${p}\``)
    lines.push(...more(Math.min(SHOWN_PATHS, uncommitted.paths.length), uncommitted.total), ...(uncommitted.total ? [] : ['None.']), '')
  }
  return lines.join('\n')
}
