import { fork } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const shared = process.send && process.argv[2] === '--worker'
const builds = new Map()
const outputs = new Set()

// A worker can request both formats. Only its own reply ends a request.
// File assignments are sent only between suites, after their work settles.
function request (kind) {
  return new Promise((resolve, reject) => {
    function cleanup () {
      process.off('message', receive)
      process.off('disconnect', disconnect)
    }
    function disconnect () {
      cleanup()
      reject(new Error('Lost the test runner while waiting for the client build'))
    }
    function receive (reply) {
      if (reply?.clientBuild !== kind) return
      cleanup()
      if (reply.file) resolve({ file: reply.file, dir: path.dirname(reply.file) })
      else reject(new Error(reply.error ?? 'No test client build'))
    }
    process.on('message', receive)
    process.once('disconnect', disconnect)
    process.send({ clientBuild: kind })
  })
}

async function compile (kind) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-appbuild-'))
  outputs.add(dir)
  await new Promise((resolve, reject) => {
    const child = fork(new URL('./compile.mjs', import.meta.url), [kind, dir], { execArgv: [] })
    let built = false
    child.on('message', message => { built = message?.built === kind })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (built && code === 0) resolve()
      else reject(new Error(`The ${kind} test build failed (${signal ?? code})`))
    })
  })
  const file = path.join(dir, kind === 'chromium' ? 'index.html' : 'app.js')
  await fs.access(file)
  return { dir, file }
}

// Keep one immutable bundle of each format until every worker has exited.
export async function buildApp (kind = 'jsdom') {
  if (!['jsdom', 'chromium'].includes(kind)) throw Error('Unknown test client format')
  if (!builds.has(kind)) builds.set(kind, shared ? request(kind) : compile(kind))
  return builds.get(kind)
}

export async function cleanupBuild () {
  if (!shared) await Promise.allSettled(builds.values())
  await Promise.all([...outputs].map(dir => fs.rm(dir, { recursive: true, force: true }).catch(() => {})))
  outputs.clear()
  builds.clear()
}
