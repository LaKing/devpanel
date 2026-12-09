// Full verification snapshot: a checkpoint's commit compared with what the cycle tested: the tested views, and what
// was committed beyond them.
import { NUL, readGit, bounded, inside, below, matches } from './git.mjs'

// ---------------------------------------------- the commit against the tested bytes

/** `<mode> <type> <oid>\t<path>` entries of a tree under a path, keyed by the path below it. */
async function listTree (where, commit, at, git) {
  const out = (await git([...where, 'ls-tree', '-r', '-z', '--full-tree', commit, ...(at ? ['--', at] : [])])).split(NUL).filter(Boolean)
  const map = new Map()
  for (const line of out) {
    const tab = line.indexOf('\t')
    const [mode, , oid] = line.slice(0, tab).split(' ')
    const rel = line.slice(tab + 1)
    if (inside(rel, at)) map.set(below(rel, at), { mode, oid })
  }
  return map
}

const objectFormat = async (where, git) => (await git([...where, 'rev-parse', '--show-object-format']).catch(() => 'sha1\n')).trim()

/**
 * The version files a checkpoint is expected to change, and how: only the version itself, each
 * rule answering whether the committed bytes are the tested bytes with exactly that change.
 * Anything else in them makes the file untested.
 */
const VERSION_RULES = {
  version: (tested, committed, before, after) => {
    const lines = tested.split('\n')
    return lines[0].trim() === before && committed === [after, ...lines.slice(1)].join('\n')
  },
  // The top-level "version" only.
  'package.json': (tested, committed, before, after) => jsonVersionsOnly(tested, committed, before, after, (doc) => [doc]),
  // The top-level "version" and packages[""].version only.
  'package-lock.json': (tested, committed, before, after) => jsonVersionsOnly(tested, committed, before, after, (doc) => [doc, doc.packages?.['']].filter(Boolean))
}

const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))

const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v

/**
 * Located structurally: the tested document with its named objects' `version` set from `before` to `after` must
 * equal the committed one, the top-level version must read `after`, and the bytes may differ only where the
 * version string was written (the committed text with every `"<after>"` turned back into `"<before>"` is the
 * tested text). A nested version, any other key, or reformatting makes it false.
 */
function jsonVersionsOnly (tested, committed, before, after, holders) {
  let t, c
  try { t = JSON.parse(tested); c = JSON.parse(committed) } catch { return false }
  if (!t || typeof t !== 'object' || t.version !== before || c?.version !== after) return false
  for (const holder of holders(t)) if (holder.version === before) holder.version = after
  if (!sameJson(t, c)) return false
  return committed.split(JSON.stringify(after)).join(JSON.stringify(before)) === tested
}

/**
 * The checkpoint's commit `commit` in `checkout` against every tested view of that checkout
 * (approach (a)). A view is the project's own snapshot (`at` and `prefix` empty) or an
 * instance's materialized copy of a part of it (`at` the link in the instance snapshot,
 * `prefix` the owner-relative path). The tested side is listed in the view's repository and
 * the committed side in the checkout; they are compared by mode and blob id. A path a view
 * holds that the commit holds differently (`differs-from-tested`) or not at all
 * (`absent-from-commit`), or that the commit holds and the view does not, is untested, unless
 * it is a root version file whose committed bytes are the tested bytes with only the version
 * changed (`bumped`). A path the commit changed since `headBefore` that no view holds is
 * untested as `outside-every-snapshot`. Different object formats make the comparison `incomparable`.
 *
 * A `followed` view (followedViews) is a link of the project's own snapshot: it takes part only when
 * the commit holds files below the link, that is when the checkpoint committed the linked content
 * itself. A commit that holds the link as a link, or nothing there, is not compared with it.
 */
/** Whether a view never held a path below its prefix: excluded, skipped by the owner's selection, or under a link of its own. */
const dropOf = (view) => (rel) => matches(view.at ? `${view.at}/${rel}`.replace(/\/$/, '') : rel, view.consumerExcludes ?? []) || matches(rel, view.excludes ?? []) || (view.skipped ?? []).some((s) => inside(rel, s)) || (view.links ?? []).some((l) => inside(rel, l))

export async function committedBeyond ({ checkout, commit, headBefore = null, views = [], versionBefore = null, versionAfter = null, git = readGit }) {
  const here = ['-C', checkout]
  const held = new Map()
  const committedAt = async (view) => {
    if (!held.has(view)) held.set(view, await listTree(here, commit, view.prefix, git))
    return held.get(view)
  }
  const used = []
  // A link held as a link lists as the one entry '' (the link itself), which is no file below it.
  for (const view of views) if (!view.followed || [...(await committedAt(view)).keys()].some((rel) => rel !== '')) used.push(view)
  views = used
  const covered = (p) => views.some((v) => inside(p, v.prefix) && !dropOf(v)(below(p, v.prefix)))
  const format = await objectFormat(here, git)
  for (const view of views) {
    if (await objectFormat(['--git-dir', view.repository], git) !== format) {
      const all = [...(await listTree(here, commit, '', git)).keys()]
      return { state: 'incomparable', reason: 'object-format', commit, untested: bounded(all.map((p) => ({ path: p, reason: 'incomparable' }))), bumped: [], views: views.length }
    }
  }
  const differing = new Map()
  for (const view of views) {
    const drop = dropOf(view)
    const tested = await listTree(['--git-dir', view.repository], view.commit, view.at, git)
    const committed = await committedAt(view)
    // Both sides in full: a tested path the commit lacks (deleted, or an untracked file the snapshot held that
    // went away) is a difference as much as a committed path the view never held.
    for (const rel of new Set([...tested.keys(), ...committed.keys()])) {
      if (drop(rel)) continue
      const t = tested.get(rel)
      const c = committed.get(rel)
      if (t && c && t.mode === c.mode && t.oid === c.oid) continue
      const p = [view.prefix, rel].filter(Boolean).join('/')
      if (!differing.has(p)) differing.set(p, { view, tested: t, committed: c })
    }
  }
  const untested = []
  const bumped = []
  for (const [p, d] of differing) {
    const rule = VERSION_RULES[p]
    if (rule && d.tested && d.committed && versionBefore && versionAfter && versionBefore !== versionAfter) {
      const testedText = await git(['--git-dir', d.view.repository, 'cat-file', 'blob', d.tested.oid]).catch(() => null)
      const committedText = await git([...here, 'cat-file', 'blob', d.committed.oid]).catch(() => null)
      if (testedText !== null && committedText !== null && d.tested.mode === d.committed.mode && rule(testedText, committedText, versionBefore, versionAfter)) { bumped.push(p); continue }
      untested.push({ path: p, reason: 'beyond-version-change' })
      continue
    }
    untested.push({ path: p, reason: d.committed ? 'differs-from-tested' : 'absent-from-commit' })
  }
  const changed = headBefore
    ? (await git([...here, 'diff-tree', '-r', '--no-renames', '--name-only', '-z', headBefore, commit])).split(NUL).filter(Boolean)
    : [...(await listTree(here, commit, '', git)).keys()]
  for (const p of changed) if (!covered(p) && !differing.has(p)) untested.push({ path: p, reason: 'outside-every-snapshot' })
  return { state: 'compared', commit, untested: bounded(untested), bumped, views: views.length }
}

/**
 * The tested views of a checkout among a cycle's entries: the entry of the project itself
 * (its own tree) and every link an entry materialized from that checkout.
 */
export function testedViews (checkout, project, entries) {
  const views = []
  for (const e of entries) {
    const s = e.snapshot
    if (!s?.repository || !s.baseCommit) continue
    if (e.project === project && s.ownCommit) views.push({ repository: s.repository, commit: s.ownCommit, at: '', prefix: '', excludes: s.excludes ?? [], links: (s.links ?? []).map((l) => l.path) })
    for (const l of s.links ?? []) if (l.owner === checkout) views.push({ repository: s.repository, commit: s.baseCommit, at: l.path, prefix: l.prefix, consumerExcludes: l.consumerExcludes ?? [], skipped: l.skipped ?? [] })
  }
  return views
}

/**
 * The links of a project's own snapshot as views of its own checkout, for a checkpoint that commits what its links
 * point at (it follows them, so the instance's commit holds the framework's files below the link's path): the
 * materialized copy the instance was tested with, read at the link in the snapshot and compared below the same path
 * in the commit. Without them every such file reads `outside-every-snapshot`, although it is exactly what was tested.
 * Kept apart from testedViews: a derived entry's coverage reads that list's link views as copies of ANOTHER checkout.
 */
export function followedViews (checkout, project, entries) {
  const views = []
  for (const e of entries) {
    const s = e.snapshot
    if (e.project !== project || !s?.repository || !s.baseCommit) continue
    for (const l of s.links ?? []) if (l.owner !== checkout) views.push({ repository: s.repository, commit: s.baseCommit, at: l.path, prefix: l.path, consumerExcludes: l.consumerExcludes ?? [], skipped: l.skipped ?? [], followed: true })
  }
  return views
}

/**
 * A framework checkout's paths read through instance snapshots' copies of it (the link views testedViews gives for
 * the framework's checkout): `materialized(rel)` says whether any view held the owner-relative path, `read(rel)` what
 * the views held there, as staging-coverage.mjs `holds` reads it ({mode, sha1|sha256}, null when absent). Views that
 * disagree on a path read as `{ other: true }`, which matches no delivered state. Each view's tree is listed once.
 */
export function viewReader (views, { git = readGit } = {}) {
  const linked = views.filter((v) => v.at)
  const trees = new Map()
  const treeOf = (view) => {
    if (!trees.has(view)) trees.set(view, listTree(['--git-dir', view.repository], view.commit, view.at, git))
    return trees.get(view)
  }
  const holding = (rel) => linked.filter((v) => inside(rel, v.prefix) && !dropOf(v)(below(rel, v.prefix)))
  return {
    materialized: (rel) => holding(rel).length > 0,
    async read (rel) {
      const seen = []
      for (const view of holding(rel)) {
        const e = (await treeOf(view)).get(below(rel, view.prefix))
        seen.push(e ? { mode: e.mode, [e.oid.length === 64 ? 'sha256' : 'sha1']: e.oid } : null)
      }
      if (!seen.length) return null
      return seen.every((s) => JSON.stringify(s) === JSON.stringify(seen[0])) ? seen[0] : { other: true }
    }
  }
}
