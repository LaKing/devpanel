// What a delivery changed, read from its patch, and the comparison of that content with a tree.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { splitPatch } from '../runtime/patch-check.mjs'

/**
 * When coverage began, the same for every project and whatever it has configured,
 * so the same records always read the same. Older deliveries were never tracked,
 * and what their paths have held since names nothing anyone can act on.
 */
export const COVERAGE_BASELINE = '2026-11-03T00:00:00.000Z'

export const DEPLOYMENT_UNPROVEN = 'deployed-content-unproven'

export const LIVE = ['preflighting', 'pending', 'running', 'stopping', 'paused']

export const ENDED = ['completed', 'blocked', 'failed', 'cancelled']

export const NAMES_IN_WORDS = 20

export const safe = (rel) => typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && rel.split('/').every((p) => p && p !== '.' && p !== '..')

const blobOf = (id) => (id && !/^0+$/.test(id) ? { blob: id } : {})

export const delivery = (d) => `\`${d.runId}\`${d.issueId ? ` (${d.issueId})` : ''}`

/** A file header whose two sides are the same unquoted path: `--no-renames` makes every one so, spaces included. */
function sameSides (body) {
  const rest = /^diff --git (.*)$/m.exec(body)?.[1]
  if (!rest || rest.length < 5 || rest.startsWith('"')) return null
  const name = rest.slice(2, 2 + (rest.length - 5) / 2)
  return rest === `a/${name} b/${name}` ? name : null
}

/**
 * Per path, what a delivery's own patch (`--binary --full-index --no-renames`)
 * says stood before and after it: `{ blob, mode }`, null for absent. A mode-only
 * change has no index line, so no blob, and its bytes are not on record
 * (deliveredContent reads such a delivery as unknown). Null when a header cannot be read.
 */
export function parsePatchContent (text) {
  const entries = []
  for (const section of splitPatch(text)) {
    const rel = section.path ?? sameSides(section.body)
    if (!rel) return null
    let oldMode = null, newMode = null, index = null, added = false, deleted = false
    for (const line of section.body.split('\n').slice(1)) {
      if (line.startsWith('@@ ') || line.startsWith('--- ') || line === 'GIT binary patch') break
      let m
      if ((m = /^old mode (\d+)$/.exec(line))) oldMode = m[1]
      else if ((m = /^new mode (\d+)$/.exec(line))) newMode = m[1]
      else if ((m = /^new file mode (\d+)$/.exec(line))) { newMode = m[1]; added = true }
      else if ((m = /^deleted file mode (\d+)$/.exec(line))) { oldMode = m[1]; deleted = true }
      else if ((m = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (\d+))?$/.exec(line))) index = { pre: m[1], post: m[2], mode: m[3] ?? null }
    }
    if (!index && !(oldMode && newMode)) return null
    entries.push({
      path: rel,
      pre: added ? null : { ...blobOf(index?.pre), mode: oldMode ?? index?.mode },
      post: deleted ? null : { ...blobOf(index?.post), mode: newMode ?? index?.mode }
    })
  }
  return entries
}

/** Does what was read at a path (gitIdentity) hold this recorded state? A state with no blob holds nothing: unknown content is no match. */
export function holds (state, read) {
  if (state === null) return read === null
  if (!read || read.other || read.mode !== state.mode || !state.blob) return false
  return read[state.blob.length === 64 ? 'sha256' : 'sha1'] === state.blob
}

/** Two recorded states; an unknown before-image (undefined) or unknown content (no blob) never equals anything. */
const sameState = (a, b) => {
  if (a === undefined || b === undefined) return false
  if (a === null || b === null) return a === b
  return a.mode === b.mode && Boolean(a.blob) && a.blob === b.blob
}

/**
 * How a run's work reached the development checkout, if it did. Stricter than the
 * overview's deliveryOf: a retained patch or an unmerged commit is not in the
 * checkout. `at` is the order deliveries are read in, a landing's the time it was
 * recorded, not the time it claims.
 */
export function deliveredRun (run, { checkouts = [] } = {}) {
  if (run.landed) return { kind: 'manual', action: 'landed', at: run.landed.recordedAt ?? null }
  if (run.artifactApplication?.verified === true) return { kind: 'engine', action: 'artifact-applied', at: run.artifactApplication.completedAt ?? null }
  const d = run.delivery
  if (d?.completedAt && d.action === 'apply-to-source' && d.application?.verified === true) return { kind: 'engine', action: d.action, at: d.completedAt }
  if (d?.completedAt && d.action === 'in-place' && run.revisions?.length) return { kind: 'engine', action: d.action, at: d.completedAt }
  const merged = run.integration
  if (merged?.phase === 'complete' && merged.mergeCommit && (merged.worktrees?.updated ?? []).some((w) => checkouts.includes(w))) {
    return { kind: 'engine', action: 'integrated', at: merged.at ?? d?.completedAt ?? null }
  }
  return null
}

export const before = (d, at) => Boolean(d.at && at) && Date.parse(d.at) <= Date.parse(at)

/** From before the baseline, by the delivery's time or, on an older record with none, its run's. A run with no time at all stays listed: nothing shows it is old. */
export const isHistory = (delivered, run) => Date.parse(delivered.at ?? run.endedAt ?? run.startedAt ?? '') < Date.parse(COVERAGE_BASELINE)

const patchMemo = new Map()

export const execTar = (args, maxBuffer = 256 * 1024 * 1024) => new Promise((resolve, reject) =>
  execFile('tar', args, { maxBuffer }, (error, stdout) => (error ? reject(error) : resolve(stdout))))

// A cold preview and the end of a cycle may ask for the same packed patch.
// Share only the same file version while reading it. A failure is never cached.
const reading = new Map()
const patchVersion = (file, member, stat) => [file, member, stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('\0')

/** The patch a run delivered, parsed once per version of the file holding it: its own, or its packed issue's bundle. */
async function patchEntries (issue, run, ref) {
  const file = issue.packed ? issue.location : path.join(issue.path, 'runs', run.runId, ref)
  const member = issue.packed ? `${issue.id}/runs/${run.runId}/${ref}` : ''
  const version = async () => patchVersion(file, member, await fs.stat(file, { bigint: true }))
  const key = await version()
  if (patchMemo.has(key)) return patchMemo.get(key)
  if (reading.has(key)) return reading.get(key)
  const read = async () => {
    const text = issue.packed ? await execTar(['-xzOf', file, member]) : await fs.readFile(file, 'utf8')
    if (await version() !== key) throw new Error('delivery changed during read')
    const entries = parsePatchContent(text)
    if (patchMemo.size >= 5000) patchMemo.delete(patchMemo.keys().next().value)
    patchMemo.set(key, entries)
    return entries
  }
  const task = read()
  reading.set(key, task)
  try { return await task } finally { reading.delete(key) }
}

/** A landing's patch: the delivered one when it is the revision landed, else that revision's check artifact. */
function landedPatchRef (run) {
  const revision = run.landed.revision
  if (run.delivery?.artifactRef && run.delivery.revision === revision) return run.delivery.artifactRef
  const check = [...(run.checkResults ?? []), ...(run.checkHistory ?? [])].reverse().find((c) => c.dir && c.revision === revision)
  if (!check) return null
  return path.posix.join(check.dir, 'artifacts', `${(check.migratedFrom ?? check.revision).replace('sha256:', '').slice(0, 16)}.patch`)
}

/**
 * The bytes a delivery left, path by path, or the reason they cannot be known,
 * which reads as indeterminate and never as covered.
 */
async function deliveredContent (issue, run) {
  if (run.landed && !/^none\.?$/i.test(run.landed.handChanges?.trim() ?? '')) return { reason: 'landed-with-hand-changes' }
  if (!run.landed && !run.artifactApplication && run.delivery?.action === 'in-place') {
    return run.delivery.content ? { entries: run.delivery.content } : { reason: 'no-content-on-record' }
  }
  const ref = run.landed ? landedPatchRef(run) : run.delivery?.artifactRef
  if (!ref) return { reason: 'no-patch-on-record' }
  const entries = await patchEntries(issue, run, ref).catch(() => null)
  if (!entries?.length) return { reason: 'patch-unreadable' }
  // A chmod names modes and no blob, so no comparison can say its bytes are the ones it left.
  return entries.some((e) => e.post && !e.post.blob) ? { reason: 'mode-only-bytes-unknown', paths: entries.map((e) => e.path) } : { entries }
}

/** Read once, when something asks: a delivery no question reaches never has its patch or bundle opened. */
export const contentOf = async (d) => (d.content ??= await deliveredContent(d.issue, d.run))

/** The paths a delivery's record names; null when it names none (older than the field, or a landing of another revision), and then only its patch can say. */
export const recordedPaths = (run) => (run.landed && run.delivery?.revision !== run.landed.revision ? null : run.delivery?.changedPaths ?? null)

/** What later deliveries built on this path's state left there, in order: this delivery's own first. */
export async function chainPosts (d, entry, deliveries, upTo, readContent = contentOf) {
  const posts = [entry.post]
  let tip = entry.post
  for (const later of deliveries.slice(deliveries.indexOf(d) + 1)) {
    if (upTo && !before(later, upTo)) break
    // A later delivery whose record shows it left this path alone keeps its patch and bundle closed.
    if (recordedPaths(later.run)?.includes(entry.path) === false) continue
    const next = (await readContent(later)).entries?.find((e) => e.path === entry.path)
    if (!next) continue
    if (!sameState(next.pre, tip)) break
    tip = next.post
    posts.push(tip)
  }
  return posts
}

/** A run against one reading of the tree: covered, with what superseded it, or the paths the reading does not explain. */
export async function compare (d, deliveries, read, upTo, posts = chainPosts) {
  const superseded = []
  const paths = []
  for (const entry of d.content.entries) {
    const found = await read(entry.path)
    // Its own bytes answer it: only a path that differs asks what later deliveries left.
    if (holds(entry.post, found)) continue
    if ((await posts(d, entry, deliveries, upTo)).some((post) => holds(post, found))) superseded.push(entry.path)
    else paths.push(entry.path)
  }
  return { paths, superseded }
}
