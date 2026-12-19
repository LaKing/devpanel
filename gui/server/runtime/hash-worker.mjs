import crypto from 'node:crypto'
import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { readFiles } from './hash-files.mjs'

// Avoid one libuv round trip per file operation on large trees. Only the
// dedicated thread blocks, and one buffer serves even very large files.
const buffer = Buffer.allocUnsafe(64 * 1024)
const io = {
  lstat: fs.lstatSync,
  readlink: fs.readlinkSync,
  read (file) {
    const fd = fs.openSync(file, 'r')
    try {
      const { mode } = fs.fstatSync(fd)
      const hash = crypto.createHash('sha256')
      let n
      while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n))
      return { mode, contentHash: 'sha256:' + hash.digest('hex') }
    } finally { fs.closeSync(fd) }
  }
}
const { dir, files, options } = workerData
parentPort.postMessage(await readFiles(dir, files, { ...options, concurrency: 1 }, io))
