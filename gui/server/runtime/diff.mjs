import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { worktreeGitArgs, engineGitEnv } from './engine-git.mjs'
import { fenceStubSet, isResultPath } from './fingerprint.mjs'
import { generatedFiles } from './generated-files.mjs'
import { splitPatch } from './patch-check.mjs'
import { writeAtomic } from './persistence.mjs'

const exec = promisify(execFile)
const NL = String.fromCharCode(10)

/*
 * The candidate as a patch, for a reviewer.
 *
 * An auditor handed the author's report and a fingerprint has the author's
 * account of the change, not the change. This renders what the worktree
 * actually differs by from the base commit — tracked edits and untracked files
 * alike — as a unified diff the reviewer reads before anything else. Read-only:
 * `git diff` refreshes stat caches at most, which source integrity treats as no
 * change, and nothing here touches the index or HEAD.
 */
export const DEFAULT_DIFF_LIMIT = 256 * 1024
/** What the fingerprint leaves out (fingerprint.mjs DEFAULT_EXCLUDES); `.git` is never listed. */
const FINGERPRINT_EXCLUDES = ['node_modules', '.devpanel-lock']

/** Untracked paths without the fence's stubs: the fingerprint does not hold them, so the patch will not. */
const withoutFenceStubs = async (dir, paths, stubs) => {
  const fence = await fenceStubSet(dir, stubs)
  return paths.filter((rel) => !fence.has(rel))
}

/** Untracked paths without the project's generated files: the same predicate, Git directory, index and baseline as the fingerprint's. */
const withoutGenerated = async (dir, paths, generated, { gitDir, index, baseline }) => {
  if (!generated?.length) return paths
  const left = await generatedFiles(dir, generated, { gitDir, index, baseline })
  return paths.filter((rel) => !left.has(rel))
}

const git = async (dir, args, { maxBuffer = 64 * 1024 * 1024, gitDir = null, timeout = 0, index = null } = {}) => {
  try {
    return (await exec('git', [...worktreeGitArgs(dir, gitDir), ...args], { env: engineGitEnv({ GIT_OPTIONAL_LOCKS: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) }), maxBuffer, timeout })).stdout
  } catch (error) {
    // `git diff --no-index` exits 1 when files differ; that is the normal case.
    if (typeof error.code === 'number' && error.code === 1 && typeof error.stdout === 'string') return error.stdout
    throw error
  }
}

/**
 * `index` names an index file to read instead of the worktree's own: "tracked"
 * is then what that index holds (the diff against a commit that is not the
 * worktree's base, delivery-return.mjs). `generated` is the run's
 * `workspace.generatedFiles` and needs the run's `baseline` (generated-files.mjs).
 *
 * @returns {{ text: string, files: number, truncated: boolean, bytes: number }}
 */
export async function candidateDiff (workspacePath, { baseCommit = null, maxBytes = DEFAULT_DIFF_LIMIT, gitDir = null, fenceStubs = [], resultCollections = null, index = null, generated = null, baseline = null } = {}) {
  if (!workspacePath) return { text: '', files: 0, truncated: false, bytes: 0 }
  const base = baseCommit ?? 'HEAD'
  const parts = []
  let files = 0
  // Tracked changes, staged or not, against the base the worktree was cut from.
  const tracked = await git(workspacePath, ['diff', '--full-index', '--no-color', '--no-ext-diff', '--no-renames', base, '--'], { gitDir, index })
  if (tracked.trim()) { parts.push(tracked); files += (tracked.match(/^diff --git /gm) ?? []).length }
  // Untracked files are part of the candidate too; render each as a new file.
  // The scope is the fingerprint's, not .gitignore's: a file the writer adds
  // AND ignores is still delivered, so the reviewer sees it, marked (audit I10).
  // Only the project's generated files are left out, as the fingerprint leaves them out.
  const list = async (extra) => (await git(workspacePath, ['ls-files', '--others', '-z', ...extra], { gitDir, index })).split('\0').filter(Boolean)
  const listed = await withoutFenceStubs(workspacePath, await list(FINGERPRINT_EXCLUDES.map((e) => `--exclude=${e}`)), fenceStubs)
  const untracked = (await withoutGenerated(workspacePath, listed, generated, { gitDir, index, baseline })).filter((file) => !isResultPath(file, resultCollections)).sort()
  const notIgnored = new Set(await list(['--exclude-standard']))
  for (const file of untracked) {
    files += 1
    const one = await git(workspacePath, ['diff', '--full-index', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file], { gitDir }).catch(() => `diff --git a/${file} b/${file}${NL}new file (unreadable)${NL}`)
    const marked = notIgnored.has(file) ? '' : `# ${file}: matched by an ignore rule in the worktree, yet part of the candidate and delivered${NL}`
    parts.push(marked + one.replace(/^diff --git a\/dev\/null b\/(.*)$/m, 'diff --git a/$1 b/$1'))
  }
  let text = parts.join('')
  const bytes = Buffer.byteLength(text)
  let truncated = false
  if (bytes > maxBytes) {
    truncated = true
    text = Buffer.from(text).subarray(0, maxBytes).toString('utf8') + `${NL}${NL}[diff truncated at ${maxBytes} bytes of ${bytes}; read the rest in the worktree]${NL}`
  }
  if (!text) text = '(the worktree is identical to the base commit: no candidate changes)' + NL
  return { text, files, truncated, bytes }
}

// Only omit a file from a repeat review if both patches can be partitioned
// losslessly. Unusual headers, ignored-file annotations and unreadable files
// keep the ordinary full review.
function reviewSections (text) {
  if (text.startsWith('(the worktree is identical to the base commit:')) return new Map()
  const sections = splitPatch(text)
  if (!sections.length || sections.some((s) => !s.path || s.body.includes('\n# ') || s.body.includes('\nnew file (unreadable)')) ||
      sections.map((s) => s.body).join('') !== text) return null
  const byPath = new Map(sections.map((s) => [s.path, s.body]))
  return byPath.size === sections.length ? byPath : null
}

/** Present a large repeat review by changed files. The full base-relative patch stays readable at every review. */
export async function reviewDiff ({ diff, dir, revision, previous = null, maxBytes = DEFAULT_DIFF_LIMIT }) {
  const valid = (id) => typeof id === 'string' && /^sha256:[0-9a-f]{64}$/.test(id)
  if (!valid(revision) || diff.truncated) throw new Error('Review evidence requires a complete diff and a revision fingerprint')
  const file = (id) => path.join(dir, id.slice(7) + '.patch')
  const currentFile = file(revision)
  const old = valid(previous) ? await fs.readFile(file(previous), 'utf8').catch(() => null) : null
  await writeAtomic(currentFile, diff.text)
  let text = diff.text
  let note = ''
  if (old !== null && diff.bytes > 32 * 1024) {
    const before = reviewSections(old)
    const after = reviewSections(text)
    if (before && after) {
      const changed = [...after].filter(([p, body]) => before.get(p) !== body)
      const reverted = [...before.keys()].filter((p) => !after.has(p))
      const excerpt = changed.map(([, body]) => body).join('')
      if (Buffer.byteLength(excerpt) < diff.bytes) {
        note = `Since your review of ${previous}, ${changed.length} file(s) have new base-relative patch sections and ${reverted.length} returned to base.\n`
        if (reverted.length) note += `Returned to base: ${JSON.stringify(reverted)}. Earlier patch: ${file(previous)}\n`
        note += 'Review these changes and their interactions with the entire candidate. Revisit open findings and every acceptance criterion. Read the full patch if the previous review is unavailable.\n'
        text = excerpt
      }
    }
  }
  const clipped = Buffer.byteLength(text) > maxBytes
  if (clipped) text = Buffer.from(text).subarray(0, maxBytes).toString('utf8') + '\n[inline diff truncated; read the complete patch before deciding]\n'
  return { ...diff, text: note + `Complete patch against the base (${diff.files} files, ${diff.bytes} bytes): ${currentFile}\n` + text, truncated: clipped }
}

/** The paths candidateDiff would show, without their content: tracked changes and untracked files. */
export async function candidatePaths (workspacePath, { baseCommit = null, gitDir = null, timeout = 30000, fenceStubs = [], generated = null, baseline = null } = {}) {
  const names = async (args) => (await git(workspacePath, args, { gitDir, timeout })).split('\0').filter(Boolean)
  const tracked = await names(['diff', '--name-only', '-z', '--no-ext-diff', '--no-renames', baseCommit ?? 'HEAD', '--'])
  const untracked = await names(['ls-files', '--others', '-z', ...FINGERPRINT_EXCLUDES.map((e) => `--exclude=${e}`)])
  const listed = await withoutFenceStubs(workspacePath, untracked, fenceStubs)
  return [...new Set([...tracked, ...await withoutGenerated(workspacePath, listed, generated, { gitDir, baseline })])]
}
