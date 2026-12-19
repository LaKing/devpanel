// Readers of the trees a delivery is compared with: a checkout, a project's state, a retained release archive.
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { packedRunsOf, runsOf } from '../supervisor-overview.mjs'
import { gitIdentity } from '../runtime/fingerprint.mjs'
import { LIVE, safe, deliveredRun, isHistory } from './content.mjs'

export const treeReader = (root) => (rel) => (safe(rel) ? gitIdentity(path.join(root, rel)) : { other: true })

const checkoutMemo = new Map()

/** The live checkout, a file re-read unless its stat is the one it had comfortably before it was last read. */
export const checkoutReader = (root) => !root ? null : async (rel) => {
  if (!safe(rel)) return { other: true }
  const full = path.join(root, rel)
  const stat = await fs.lstat(full).catch(() => null)
  if (!stat) return null
  const key = `${stat.ino}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`
  const seen = checkoutMemo.get(full)
  if (seen?.key === key && seen.readAt - stat.ctimeMs > 2000) return seen.id
  const id = await gitIdentity(full)
  if (checkoutMemo.size >= 20000) checkoutMemo.delete(checkoutMemo.keys().next().value)
  checkoutMemo.set(full, { key, id, readAt: Date.now() })
  return id
}

/** Every operation record of an issue, retry archives included: its folder's, or its packed summary's copy. */
export async function readOperationFiles (issue) {
  if (issue.packed) {
    if (issue.stagingOperations === 0) return []
    const [{ packedSummary }, { ISSUES_DIR }] = await Promise.all([import('../issue-bundle.mjs'), import('../issues.js')])
    return (await packedSummary(ISSUES_DIR, issue.project, issue.id))?.operations ?? []
  }
  const dir = path.join(issue.path, 'operations')
  const names = await fs.readdir(dir).catch(() => [])
  const out = []
  for (const name of names.filter((n) => /^staging-deployment(-.+)?\.json$/.test(n))) {
    const op = await fs.readFile(path.join(dir, name), 'utf8').then(JSON.parse).catch(() => null)
    if (op) out.push(op)
  }
  return out
}

/** The project as this reading needs it: deliveries in order, staging releases, deployments, what is live. */
export async function projectState ({ project, projectPath = null, lists = null, listIssues, listHomes = null, readRuns = runsOf, readPackedRuns = packedRunsOf, readOperations = readOperationFiles }, signal) {
  signal?.throwIfAborted()
  const [open, archived] = lists ? [lists.open, lists.archived] : await Promise.all([listIssues(project), listIssues(project, { archived: true })])
  signal?.throwIfAborted()
  // The full verification releases to staging from its run homes: what those carried is covered too.
  const homes = await (listHomes ?? (await import('../issues.js')).listRunHomes)(project).catch(() => [])
  signal?.throwIfAborted()
  const checkouts = projectPath ? [projectPath, await fs.realpath(projectPath).catch(() => projectPath)] : []
  const state = { project, projectPath, deliveries: [], history: 0, stagings: [], deployments: [], liveRuns: [] }
  for (const issue of [...open, ...archived, ...homes]) {
    signal?.throwIfAborted()
    const history = issue.packed ? await readPackedRuns(issue.project ?? project, issue.id) : await readRuns(issue.path)
    signal?.throwIfAborted()
    for (const run of history) {
      if (LIVE.includes(run.status)) state.liveRuns.push({ issueId: issue.id, runId: run.runId, status: run.status })
      const delivered = deliveredRun(run, { checkouts })
      if (delivered && isHistory(delivered, run)) state.history++
      else if (delivered) state.deliveries.push({ issue, issueId: issue.id, runId: run.runId, run, ...delivered })
      if (run.release?.tactic === 'staging') state.stagings.push({ issue, run })
    }
    for (const operation of await readOperations({ ...issue, project: issue.project ?? project })) state.deployments.push({ issue, operation })
  }
  state.deliveries.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.runId.localeCompare(b.runId))
  state.stagings.sort((a, b) => String(b.run.startedAt ?? '').localeCompare(String(a.run.startedAt ?? '')))
  state.named = new Set()
  const remember = (coverage) => { for (const e of coverage?.indeterminate ?? []) state.named.add(`${e.runId}\0${e.reason}`) }
  for (const { run } of state.stagings) remember(run.release.coverage)
  for (const { operation } of state.deployments) remember(operation.coverage)
  return state
}

const archiveHash = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256')
  createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')))
})

/** Copy one member of a packed issue's bundle out to a file, unheld. */
async function extractMember (bundle, member, target) {
  const child = spawn('tar', ['-xzOf', bundle, member], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))))
  })
  await Promise.all([pipeline(child.stdout, createWriteStream(target)), exited])
}

const NOT_FOUND = /^tar: .*: Not found in archive$|^tar: Exiting with failure status due to previous errors$/

/** Named members of a release archive, read from the archive. Members it lacks read as absent; any other trouble throws. */
export async function readTarMembers (archive, paths) {
  const found = new Map()
  const asked = paths.filter(safe)
  for (const rel of paths) if (!safe(rel)) found.set(rel, { other: true })
  if (!asked.length) return found
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-staging-coverage-'))
  try {
    await new Promise((resolve, reject) => {
      const child = execFile('tar', ['-xf', archive, '-C', dir, '--null', '--no-wildcards', '--verbatim-files-from', '-T', '-'], { maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
        if (!error) return resolve()
        const lines = String(stderr).split('\n').filter(Boolean)
        if (error.code === 2 && lines.length && lines.every((line) => NOT_FOUND.test(line))) return resolve()
        reject(error)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(asked.map((rel) => `./${rel}\0`).join(''))
    })
    for (const rel of asked) found.set(rel, await gitIdentity(path.join(dir, rel)))
    return found
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const tarMemo = new Map()

/**
 * A pre-feature green release's snapshot, from its retained archive verified
 * against the hash on its record; a missing or changed archive establishes
 * nothing. Reads the whole archive once per new set of paths, one reader at a
 * time per archive, and keeps what it read for the life of the process.
 */
export async function retainedSnapshot ({ issue, run }, paths) {
  const sha256 = run.release.sha256
  if (!sha256) return null
  const memo = tarMemo.get(sha256) ?? { reads: new Map(), queue: Promise.resolve() }
  tarMemo.set(sha256, memo)
  const work = memo.queue.then(async () => {
    const missing = paths.filter((rel) => !memo.reads.has(rel))
    if (!missing.length) return memo.reads
    let scratch = null
    try {
      let archive = issue.packed ? null : path.join(issue.path, 'runs', run.runId, 'artifacts', 'release.tar')
      if (issue.packed) {
        scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-staging-archive-'))
        archive = path.join(scratch, 'release.tar')
        await extractMember(issue.location, `${issue.id}/runs/${run.runId}/artifacts/release.tar`, archive)
      }
      if (await archiveHash(archive) !== sha256) return null
      for (const [rel, id] of await readTarMembers(archive, missing)) memo.reads.set(rel, id)
      return memo.reads
    } finally {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true })
    }
  }).catch(() => null)
  memo.queue = work
  return work
}
