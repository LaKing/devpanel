import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { worktreeGitArgs, engineGitEnv } from './engine-git.mjs'

const exec = promisify(execFile)
const CHUNK = 64 * 1024

/*
 * Generated files a project names (`workspace.generatedFiles`, projects/<id>.yaml): files a tool regenerates in a
 * run's worktree, such as the SKILL.md copies a Claude session's SessionStart hook writes, that are never the
 * candidate's. One predicate for capture (fingerprint.mjs candidateProjection), review (diff.mjs candidateDiff,
 * candidatePaths) and overlap, always given the run's baseline, so all of them leave out the same files and a path the
 * base holds is never left out (it would read as deleted). Delivery stages the fingerprint's entries, so it follows.
 */

/** The rule a run records on its workspace at provisioning: git-worktree runs only (an in-place baseline can hold the files). */
export function generatedRule (resolvedWorkspace, workspace) {
  const rules = resolvedWorkspace?.generatedFiles
  return rules?.length && workspace?.isolation === 'git-worktree' ? { generatedFiles: rules } : {}
}

/** Whether the file holds the marker, read in chunks so memory stays bounded whatever its size. */
async function holdsMarker (full, marker) {
  let handle
  try {
    handle = await fs.open(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) return false
    throw error
  }
  try {
    const keep = marker.length - 1   // bytes, not characters: a marker crossing a chunk boundary is still found
    const buffer = Buffer.alloc(keep + CHUNK)
    let carried = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, carried, CHUNK, null)
      if (!bytesRead) return false
      const filled = carried + bytesRead
      if (buffer.subarray(0, filled).includes(marker)) return true
      carried = Math.min(keep, filled)
      buffer.copy(buffer, 0, filled - carried, filled)
    }
  } finally {
    await handle.close()
  }
}

/**
 * The generated files in `root`: untracked and ignored by Git (the run's recorded Git directory and index), under one
 * of a rule's `under` directories, not held by `baseline`, regular files, holding the rule's marker.
 */
export async function generatedFiles (root, rules, { gitDir = null, index = null, baseline } = {}) {
  if (!rules?.length) return new Set()
  if (!baseline) throw new Error('the generated-files rule needs the run\'s baseline')
  const dirs = [...new Set(rules.flatMap((r) => r.under))]
  const { stdout } = await exec('git', [...worktreeGitArgs(root, gitDir), 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...dirs.map((d) => `:(top,literal)${d}`)],
    { env: engineGitEnv({ GIT_OPTIONAL_LOCKS: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) }), maxBuffer: 64 * 1024 * 1024 })
  const markers = rules.map((r) => ({ under: r.under, marker: Buffer.from(r.marker, 'utf8') }))
  const out = new Set()
  for (const rel of stdout.split('\0').filter(Boolean)) {
    if (baseline.has(rel)) continue
    const applying = markers.filter((r) => r.under.some((dir) => rel.startsWith(dir + '/')))
    if (!applying.length) continue
    const full = path.join(root, rel)
    const stat = await fs.lstat(full).catch(() => null)
    if (!stat?.isFile()) continue
    for (const { marker } of applying) {
      if (await holdsMarker(full, marker)) { out.add(rel); break }
    }
  }
  return out
}
