import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { orderedReads } from './ordered-reads.mjs'

// Keep file selection, ordering and the decision about reusing a digest the
// same on both paths. A symbolic link records the link itself.
const sha256 = value => 'sha256:' + crypto.createHash('sha256').update(value).digest('hex')
const local = {
  readlink: full => fs.readlink(full),
  lstat: full => fs.lstat(full),
  async read (full) {
    // A small tree can still contain several large binaries. Bound memory
    // per in-flight read and take the mode from the same open file.
    const handle = await fs.open(full, 'r')
    try {
      const { mode, size } = await handle.stat()
      if (size <= 64 * 1024) return { contentHash: sha256(await handle.readFile()), mode }
      const buffer = Buffer.allocUnsafe(64 * 1024)
      const hash = crypto.createHash('sha256')
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
        if (!bytesRead) break
        hash.update(buffer.subarray(0, bytesRead))
      }
      return { contentHash: 'sha256:' + hash.digest('hex'), mode }
    } finally { await handle.close() }
  }
}

export async function readFiles (dir, files, { rule, reuse, record, concurrency }, io = local) {
  return orderedReads(files, concurrency, async ({ rel, link }) => {
    const full = path.join(dir, rel)
    if (link) return { contentHash: sha256('link:' + await io.readlink(full)), mode: 'link' }
    let key
    if (reuse || record) {
      const stat = await io.lstat(full)
      key = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, perm: stat.mode & 0o7777 }
      const seen = reuse?.entries?.get(rel)
      if (seen && seen.rule === rule && seen.ino === key.ino && seen.size === key.size && seen.mtimeMs === key.mtimeMs &&
          seen.ctimeMs === key.ctimeMs && seen.perm === key.perm && Math.max(key.mtimeMs, key.ctimeMs) < reuse.cutoffMs) {
        return { contentHash: seen.contentHash, mode: seen.mode, key }
      }
    }
    const file = await io.read(full)
    // Git carries only the executable bit. Retained posix revisions keep the
    // permission rule with which they were originally recorded.
    const mode = rule === 'posix' ? (file.mode & 0o777).toString(8).padStart(6, '0') : (file.mode & 0o100) ? '000755' : '000644'
    return { contentHash: file.contentHash, mode, key }
  })
}

// Bound the number of readers across runs, including concurrent
// reviewers. A late read must never outlive the lock that protects its tree.
const queue = []
let active = 0
async function largeTree (workerData) {
  if (active >= 3) await new Promise(resolve => queue.push(resolve))
  else active++
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./hash-worker.mjs', import.meta.url), { workerData, execArgv: [] })
      let output, failure
      worker.once('message', data => { output = data })
      worker.once('error', error => { failure = error })
      worker.once('exit', code => {
        if (failure) return reject(failure)
        if (code !== 0 || output?.length !== workerData.files.length) return reject(new Error('incomplete file hashing worker result'))
        resolve(output)
      })
    })
  } finally {
    if (queue.length) queue.shift()()
    else active--
  }
}

async function backgroundReads (dir, files, options) {
  // Only an uncontended capture can borrow idle readers. Keep chunks
  // contiguous so both the output and the first error follow file order.
  const count = active ? 1 : Math.min(3, availableParallelism(), options.concurrency, Math.floor(files.length / 3000))
  if (count < 2) return largeTree({ dir, files, options })
  const width = Math.ceil(files.length / count)
  const groups = Array.from({ length: count }, (_, i) => files.slice(i * width, (i + 1) * width))
  // A sibling may still have the tree open when one read fails.
  const settled = await Promise.allSettled(groups.map(part => largeTree({ dir, files: part, options })))
  for (const result of settled) if (result.status === 'rejected') throw result.reason
  return settled.flatMap(result => result.value)
}

export async function hashFiles (dir, files, { rule, reuse = null, record = null, concurrency = 8 }) {
  const options = { rule, reuse, record: Boolean(record), concurrency: Math.max(1, concurrency) }
  // A warm capture mostly stats existing entries. Copying both manifests to
  // a thread takes longer than looking up their existing digests in place.
  const hashes = !reuse && files.length >= 512 && options.concurrency > 1
    ? await backgroundReads(dir, files, options)
    : await readFiles(dir, files, options)
  if (record) {
    for (const [i, { key, contentHash, mode }] of hashes.entries()) {
      if (key) record.set(files[i].rel, { ...key, rule, contentHash, mode })
    }
  }
  return hashes
}
