import { fork } from 'node:child_process'
import { availableParallelism, freemem } from 'node:os'
import { buildApp, cleanupBuild } from './browser/build.mjs'

// Each lane can start real Chromium, Node servers and Git subprocesses.
// Leave space for the shared Vite build and headroom for those children.
export function automaticJobs (cores = availableParallelism(), bytes = process.availableMemory?.() ?? freemem()) {
  if (!Number.isFinite(cores) || !Number.isFinite(bytes)) return 1
  const byMemory = Math.floor((bytes / 2 ** 30 - 1) / 2)
  return Math.max(1, Math.min(6, Math.floor(cores / 2), byMemory))
}

// Each worker keeps its own fixtures, environment and module cache. Pull the
// next file only after finishing the previous one, including asynchronous errors.
export async function * assignments () {
  while (true) {
    const next = new Promise(resolve => process.once('message', resolve))
    process.send({ ready: true })
    const file = await next
    if (file === null) return
    yield file
  }
}

export async function parallelSuites (files, count, filter) {
  const queue = [...files]
  const children = new Set()
  const failures = []
  const skipped = []
  let passed = 0
  const clients = new Map()
  let stopped = false
  function stop () {
    stopped = true
    for (const child of children) child.kill('SIGTERM')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  function worker () {
    return new Promise(resolve => {
      const child = fork(new URL('./run.mjs', import.meta.url), ['--worker', filter, ...(children.size ? [] : ['--sweep'])])
      children.add(child)
      let active = null
      let ended = false
      let result
      child.on('message', message => {
        if (message.ready) {
          active = stopped ? null : queue.shift() ?? null
          ended = active === null
          child.send(active)
        } else if (message.clientBuild) {
          // All browsers run the same immutable bundle. Keep fixture servers,
          // browser windows and storage local to each worker.
          const kind = message.clientBuild
          if (!clients.has(kind)) clients.set(kind, buildApp(kind).then(({ file }) => ({ file }), error => ({ error: error.message })))
          clients.get(kind).then(reply => {
            if (child.connected && !stopped) child.send({ clientBuild: kind, ...reply })
          })
        } else result = message
      })
      child.on('error', error => failures.push(error.message))
      child.on('close', (code, signal) => {
        children.delete(child)
        if (!ended || !result || code !== (result.failures.length ? 1 : 0)) {
          failures.push(`${active ?? 'worker'} exited unexpectedly (${signal ?? code})`)
        }
        if (result) {
          passed += result.passed
          failures.push(...result.failures)
          skipped.push(...result.skipped)
        }
        resolve()
      })
    })
  }
  try {
    await Promise.all(Array.from({ length: Math.min(count, files.length) }, worker))
  } finally {
    await Promise.all(clients.values())
    await cleanupBuild()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  if (queue.length) failures.push(`Unrun suites: ${queue.join(', ')}`)
  console.log(`\n${passed} passed, ${failures.length} failed${skipped.length ? ', ' + skipped.length + ' skipped' : ''}`)
  for (const failure of failures) console.log('  ✗', failure)
  for (const skip of skipped) console.log('  ○', skip)
  return stopped ? 130 : failures.length ? 1 : 0
}
