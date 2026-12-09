// Issue bundle: where bundles live, which ids they hold, and the file helpers of packing and unpacking.
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { withIssueLock } from '../issue-locks.mjs'

export const run = promisify(execFile)

export const BIG = { maxBuffer: 256 * 1024 * 1024 }

export const archiveRoot = (issuesDir) => path.join(issuesDir, '.archive')

export function bundleFiles (issuesDir, project, id) {
  const base = path.join(archiveRoot(issuesDir), project, id)
  return { dir: path.dirname(base), bundle: `${base}.tar.gz`, summary: `${base}.json`, runs: `${base}.runs.json`, notes: `${base}.notes.json`, receipts: `${base}.coverage-receipts.json`, repeatLookup: `${base}.repeat-lookup.json`, lock: `${base}.tar.gz.lock` }
}

export const exists = (p) => fs.access(p).then(() => true, () => false)

export const readJson = (file) => fs.readFile(file, 'utf8').then(JSON.parse)

/** The files that say an archived issue has this id; notes and receipts wait for one and hold nothing. */
export async function archivedIdHolders (issuesDir, project, id) {
  const { bundle, summary, runs } = bundleFiles(issuesDir, project, id)
  const held = await Promise.all([bundle, summary, runs].map(async (f) => (await exists(f) ? f : null)))
  return held.filter(Boolean)
}

/** A folder and an archived issue of one id, refused by name: neither may replace the other. */
export function collision (issuesDir, project, id, doing) {
  const folder = path.join(issuesDir, project, id)
  const { bundle } = bundleFiles(issuesDir, project, id)
  return Object.assign(new Error(`${doing} was refused: the folder ${folder} and the archived issue ${bundle} have the same id, ${id}, and neither may replace the other.`), { status: 409, collision: { id, folder, bundle } })
}

/** Refuses when archiving this folder would land on an archived issue of its id. */
export async function refuseArchiveOverBundle (issuesDir, project, id) {
  if ((await archivedIdHolders(issuesDir, project, id)).length) throw collision(issuesDir, project, id, `Archiving ${id}`)
}

/** Held only while an issue moves between folder and bundle, or while a listing must see each issue once. */
// Held past the wait it is ISSUE_BUSY (409, retryable), a LockHeld still (issue-locks.mjs).
export function withMoves (issuesDir, project, fn, { waitMs = 10000 } = {}) {
  return withIssueLock(path.join(archiveRoot(issuesDir), project, '.moves.lock'), { purpose: 'issue-moves', waitMs, mkdir: true }, fn)
}

/** Locks mean nothing once packed, nor do their takeover gates and publication temp files; worktrees are left out only once their changes are saved. */
const lock = (rel) => /^\.(run|step-alloc)\.lock($|\.)/.test(rel)

export async function filesIn (dir, rel = '') {
  const out = []
  for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name
    if (lock(child)) continue
    if (entry.isDirectory()) out.push(...await filesIn(dir, child))
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(child)
  }
  return out
}

/*
 * A seat can leave files or directories it made unreadable to itself (mode 000)
 * in its scratch or elsewhere under runs/. tar could not read them and the archive
 * would fail, so owner read/write (and search, on a directory) is added back on
 * everything under the issue folder that the panel's own user owns, before
 * anything is listed or read. Nothing is left out of the bundle instead: scratch
 * is part of what the run recorded. Only owner bits are added; links are not
 * followed (a link is packed as a link); what another user owns is not touched,
 * and tar still refuses it. If the pack fails later the folder simply keeps the
 * added bits.
 */
export async function restoreOwnerAccess (dir, uid = process.getuid?.()) {
  if (uid === undefined) return
  const st = await fs.lstat(dir)
  if (st.uid !== uid) return
  if (st.isDirectory()) {
    if ((st.mode & 0o700) !== 0o700) await fs.chmod(dir, (st.mode & 0o7777) | 0o700)
    for (const name of await fs.readdir(dir)) await restoreOwnerAccess(path.join(dir, name), uid)
  } else if (st.isFile() && (st.mode & 0o600) !== 0o600) {
    await fs.chmod(dir, (st.mode & 0o7777) | 0o600)
  }
}
