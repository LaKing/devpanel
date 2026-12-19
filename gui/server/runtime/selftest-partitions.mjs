import { isDeepStrictEqual } from 'node:util'
import { isSuiteLevel } from './baseline-failures.mjs'

// Neither command returns a selftest.report. Only this join can produce one.
// The same test name is often registered on many threads, so compare pairs.
function requireProof (condition, message) {
  if (!condition) throw new Error('incomplete selftest partitions — ' + message)
}

function uniqueNames (list) {
  return Array.isArray(list) && list.every(name => typeof name === 'string' && name && !/\s/.test(name)) &&
    new Set(list).size === list.length
}

export function readPart ({ text, instance, command }, part) {
  const lines = text.trimEnd().split(/\r?\n/)
  const marker = '== ' + instance.root + '/runtime/selftest.partition'
  const headers = lines.filter(l => /^== .*\/selftest\.(partition|report)$/.test(l))
  requireProof(headers.length === 1 && lines.at(-3) === marker, part + ' has no unique final partition report')
  const manifest = JSON.parse(lines.at(-2))
  const results = JSON.parse(lines.at(-1))
  requireProof(manifest?.version === 1 && manifest.part === part && Array.isArray(manifest.plan), part + ' has no matching inventory')
  requireProof(Array.isArray(results) && results.length, part + ' has no results')
  const names = manifest.plan.map(row => row?.thread)
  requireProof(uniqueNames(names) && names.includes('worker') && names.length > 1, 'invalid thread inventory')
  const expected = new Map()
  for (const { thread, tests, skipped } of manifest.plan) {
    requireProof(uniqueNames(tests) && uniqueNames(skipped), thread + ' has no unique test inventory')
    const planned = new Map(tests.map(key => [key, false]))
    for (const key of skipped) {
      requireProof(planned.has(key), thread + ' has an unknown planned skip')
      planned.set(key, true)
    }
    if ((thread === 'worker') === (part === 'worker')) expected.set(thread, planned)
  }
  const failed = []
  for (const row of results) {
    const { thread, test, skipped, error, stack } = row ?? {}
    const planned = expected.get(thread)
    requireProof(planned?.has(test) && !isSuiteLevel(test), part + ' has an unexpected, repeated or unfinished test')
    requireProof((skipped === undefined || skipped === true) && (!planned.get(test) || skipped), thread + ' has an inconsistent skip')
    // A test body can skip at runtime, with a reason. A cancelled or spoiled
    // group also emits skip rows, but those are not completed tests.
    requireProof(!row.cancelled && (!skipped || (typeof row.reason === 'string' && row.reason.trim() &&
      !/^not run:/i.test(row.reason.trim()))), thread + ' has an incomplete or unexplained skip')
    requireProof(Number.isFinite(row.ms) && row.ms >= 0, thread + ' has no valid test duration')
    requireProof(stack === undefined && (error === undefined || (!skipped && typeof error === 'string' && error)), thread + ' has an ambiguous verdict')
    if (error) failed.push({ test, thread })
    planned.delete(test)
  }
  for (const [thread, pending] of expected) requireProof(!pending.size, thread + ' is missing ' + pending.size + ' results')
  requireProof(command && !command.signal && !command.timedOut && !command.unavailable && command.passed === !failed.length &&
    command.exitCode === (failed.length ? 1 : 0), part + ' exit disagrees with its results')
  return { plan: manifest.plan, results, failed, output: lines.slice(0, -3).join('\n') }
}

export function joinPartitions (worker, others) {
  const a = readPart(worker, 'worker')
  const b = readPart(others, 'others')
  requireProof(isDeepStrictEqual(a.plan, b.plan), 'the instances listed different tests or skips')
  const results = [...b.results, ...a.results]
  const failed = [...a.failed, ...b.failed]
  const header = '== ' + worker.instance.root + '/runtime/selftest.report'
  const text = [b.output, a.output, header, JSON.stringify(results), ''].join('\n')
  return { text, count: results.length, failed, threads: a.plan.length }
}
