import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { promisify } from 'node:util'

import { createCycleRuns } from '../server/full-verification-run.mjs'
import { manualClock } from '../server/runtime/clock.mjs'
import { commitDeliveries } from '../server/staging-coverage.mjs'

export const name = 'full verification — change list bounds, draining and file versions'
const limit = Math.max(1, Math.min(6, Math.floor(os.availableParallelism() / 2)))
const when = '2026-11-20T00:00:00.000Z'
const oid = 'c'.repeat(40)
const patch = (rel) => [
  `diff --git a/${rel} b/${rel}`, 'new file mode 100644',
  `index ${'0'.repeat(40)}..${oid}`, '--- /dev/null', '+++ b/' + rel, '@@ -0,0 +1 @@', '+value', ''
].join('\n')

async function fixture (root, count) {
  const sources = []
  const runs = []
  const paths = []
  const files = []
  for (let i = 0; i < count; i++) {
    const runId = 'r-' + String(i).padStart(2, '0')
    const rel = 'file-' + i
    const base = path.join(root, 'runs', runId)
    await fs.mkdir(base, { recursive: true })
    const file = path.join(base, 'change.patch')
    files.push(file)
    await fs.writeFile(file, patch(rel))
    paths.push(rel)
    runs.push({ runId, status: 'completed', startedAt: when, endedAt: when,
      delivery: { action: 'apply-to-source', completedAt: when, application: { verified: true }, artifactRef: 'change.patch' } })
  }
  sources.push({
    own: true, project: 'fixture-project', translate: (rel) => rel,
    listIssues: async (_, { archived } = {}) => archived ? [] : [{ id: 'item', path: root }],
    listHomes: async () => [], readOperations: async () => [], readRuns: async () => runs
  })
  const compare = (signal, commits = [{ sha: 'tree', paths }]) => commitDeliveries({
    sources, commits, signal, readAt: () => async () => ({ mode: '100644', sha1: oid })
  })
  return { files, paths, compare, runs, sources }
}

async function guarded (files, around, test) {
  const original = fs.readFile
  fs.readFile = (file, ...args) => files.includes(file) ? around(file, () => original(file, ...args)) : original(file, ...args)
  try { return await test() } finally { fs.readFile = original }
}

async function consecutiveTrees (t, root) {
  t.section('a tree used by two successive commits is prefetched once in a small window')
  const pair = await fixture(path.join(root, 'consecutive'), 3)
  const chain = [
    { sha: 'first', parent: 'base', paths: pair.paths.slice(0, 2) },
    { sha: 'second', parent: 'first', paths: pair.paths.slice(1) }
  ]
  const byTree = { base: [], first: chain[0].paths, second: pair.paths }
  const lookup = sha => async rel => byTree[sha].includes(rel) ? { mode: '100644', sha1: oid } : null
  const ordinary = await commitDeliveries({ sources: pair.sources, commits: chain, readAt: lookup })
  const requests = []
  let active = 0
  let peak = 0
  const prefetch = async (sha, paths) => {
    peak = Math.max(peak, ++active)
    requests.push([sha, [...paths]])
    await turn()
    active--
  }
  const grouped = await commitDeliveries({ sources: pair.sources, commits: chain, readAt: Object.assign(sha => lookup(sha), { prefetch }) })
  t.eq('preparing the next parent never changes attribution, order or delivery history', grouped, ordinary)
  t.eq('a previously present path is not a new delivery', grouped.perCommit.second.explained, ['file-2'])
  t.eq('one union per tree includes the path needed only at its parent', requests, [
    ['first', pair.paths], ['base', pair.paths.slice(0, 2)], ['second', pair.paths.slice(1)]
  ])
  t.eq('at most two trees in flight, both finished', [peak, active], [2, 0])

  const cancel = new AbortController()
  const started = []
  const many = Array.from({ length: 20 }, (_, i) => ({ sha: String(i), paths: pair.paths }))
  let firstRead
  const prepared = []
  const allPresent = () => async () => ({ mode: '100644', sha1: oid })
  const baseline = await commitDeliveries({ sources: pair.sources, commits: many, readAt: allPresent })
  const multiple = await commitDeliveries({
    sources: pair.sources, commits: many,
    readAt: Object.assign(() => {
      firstRead ??= prepared.length
      return allPresent()
    }, { prefetch: async sha => { prepared.push(sha) } })
  })
  t.eq('only eight commits prepared before the first comparison', firstRead, 8)
  t.eq('partial last window and all earlier trees prepared once', prepared, many.map(c => c.sha))
  t.eq('all windows preserve the original comparison order', multiple, baseline)

  const stopReading = async sha => {
    active++
    started.push(sha)
    await turn()
    cancel.abort()
    await turn()
    active--
  }
  await assert.rejects(commitDeliveries({
    sources: pair.sources, commits: many, signal: cancel.signal,
    readAt: Object.assign(sha => lookup(sha), { prefetch: stopReading })
  }), { name: 'AbortError' })
  t.eq('cancellation stops queued trees and drains all active reads', [started, active], [['0', '1'], 0])
}

export default async function (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-budget-'))
  try {
    t.section('a clock expiry stops a preview from opening another checkout')
    const clock = manualClock()
    const seen = []
    const { preview } = createCycleRuns({
      fullVerification: { scope: async () => ({ projects: ['one', 'two'] }) }, supervisor: {},
      issues: { ISSUES_DIR: root }, projectPathOf: (project) => { seen.push(project); return root },
      clock, changesMs: 1000, readCheckoutsOf: async () => { clock.advance(1000); return { checkouts: [{ checkout: root }] } },
      headOf: async () => { seen.push('late-head') }
    })
    t.eq('the timeout stays explicit', (await preview()).changes, { state: 'failed', error: 'not computed within 1 s' })
    await turn()
    t.eq('no further HEAD or second checkout was opened', seen, ['one'])

    t.section('Stop ends the preview immediately at scope or change-list time')
    for (const phase of ['scope', 'changes']) {
      const request = new AbortController()
      const started = Promise.withResolvers()
      const gate = Promise.withResolvers()
      const stall = () => { started.resolve(); return gate.promise }
      const called = []
      const worker = createCycleRuns({
        fullVerification: { scope: phase === 'scope' ? stall : async () => ({ projects: ['one'] }) },
        supervisor: {}, issues: { ISSUES_DIR: root }, clock,
        changesOf: () => { called.push('changes'); return stall() }
      })
      const result = worker.preview({ signal: request.signal })
      await started.promise
      request.abort()
      const first = await Promise.race([result, turn().then(() => null)])
      gate.resolve({ projects: ['one'], repositories: [] })
      t.eq('stop does not wait on ' + phase, first?.error, 'Preview stopped before the freeze.')
      t.eq('a late result cannot replace the stop at ' + phase, await result, first)
      t.eq('no work started after Stop at ' + phase, called, phase === 'scope' ? [] : ['changes'])
    }

    t.section('a signal that predates the preview leaves the scope untouched')
    const request = new AbortController()
    request.abort()
    const alreadyStopped = createCycleRuns({
      fullVerification: { scope: async () => { seen.push('late-scope'); return { projects: [] } } },
      issues: { ISSUES_DIR: root }, supervisor: {}, clock
    })
    t.eq('an explicit stop before scope', (await alreadyStopped.preview({ signal: request.signal })).error, 'Preview stopped before the freeze.')
    t.eq('no scope read', seen, ['one'])

    t.section('expiry while loading issue history never opens another record')
    const expired = new AbortController()
    const reads = []
    await assert.rejects(commitDeliveries({
      signal: expired.signal, commits: [],
      sources: [{
        project: 'fixture-project', listHomes: async () => [],
        listIssues: async (_, { archived } = {}) => archived ? [] : [{ path: 'one' }, { path: 'two' }],
        readRuns: async (folder) => { reads.push(folder); expired.abort(); return [] },
        readOperations: async () => { reads.push('operation'); return [] }
      }]
    }), { name: 'AbortError' })
    t.eq('nothing more was read after the first history', reads, ['one'])

    t.section('two members of a bundle with coincident run and artifact names cannot share content')
    const archive = path.join(root, 'members.tar.gz')
    const members = ['first', 'second']
    for (const id of members) {
      const base = path.join(root, id, 'runs', 'same')
      await fs.mkdir(base, { recursive: true })
      await fs.writeFile(path.join(base, 'change.patch'), patch(id))
    }
    await promisify(execFile)('tar', ['-czf', archive, '-C', root, ...members])
    const packed = id => commitDeliveries({
      sources: [{
        project: 'fixture-project', own: true, translate: (rel) => rel,
        listIssues: async (_, { archived } = {}) => archived ? [{ id, packed: true, location: archive }] : [],
        listHomes: async () => [], readOperations: async () => [],
        readPackedRuns: async () => [{ runId: 'same', status: 'completed', startedAt: when, endedAt: when,
          delivery: { action: 'apply-to-source', completedAt: when, application: { verified: true }, artifactRef: 'change.patch' } }]
      }],
      commits: [{ sha: 'tree', paths: members }], readAt: () => async () => ({ mode: '100644', sha1: oid })
    })
    for (const id of [...members, ...members]) t.eq('the exact member explains only ' + id, (await packed(id)).perCommit.tree.explained, [id])

    t.section('never read a patch for an empty range, drain an expired one and preserve input order')
    const { files, paths, compare } = await fixture(root, limit * 2 + 1)
    const control = new AbortController()
    const opened = new Set()
    let active = 0
    let peak = 0
    let release
    const held = new Promise((resolve) => { release = resolve })
    let timer
    await guarded(files, async (file, next) => {
      active++
      peak = Math.max(peak, active)
      opened.add(file)
      if (opened.size === limit) { control.abort(); release() }
      try { await held; return await next() } finally { active-- }
    }, async () => {
      await compare(undefined, [])
      t.eq('no speculative content reads', opened.size, 0)
      timer = setTimeout(() => { control.abort(); release() }, 5000)
      try { await assert.rejects(compare(control.signal), { name: 'AbortError' }) } finally { clearTimeout(timer); release() }
    })
    t.eq('parallel reads stay bounded and drain before rejection', [peak, active, opened.size], [limit, 0, limit])
    t.eq('a fresh call can still attribute the original paths in order', (await compare()).perCommit.tree.explained, paths)

    t.section('only a complete disjoint path list on the delivered revision can rule out a patch read')
    const subset = await fixture(path.join(root, 'disjoint'), 7)
    const used = new Set()
    const details = subset.runs.map(r => r.delivery)
    for (const [i, d] of details.entries()) Object.assign(d, { revalidated: true, revision: 'v1', changedPaths: [subset.paths[i]] })
    delete details[2].changedPaths
    details[3].revalidated = false
    details[4].changedPaths = []
    details[5].changedPaths = ['../out']
    subset.runs[6].landed = { revision: 'v2', recordedAt: when, handChanges: 'none' }
    subset.runs[6].checkResults = [{ revision: 'v2', dir: 'validation' }]
    const alternate = path.join(path.dirname(subset.files[6]), 'validation', 'artifacts', 'v2.patch')
    await fs.mkdir(path.dirname(alternate), { recursive: true })
    await fs.writeFile(alternate, patch('file-6'))
    const match = await guarded([...subset.files, alternate], (file, next) => { used.add(file); return next() }, () =>
      subset.compare(undefined, [{ sha: 'tree', paths: [subset.paths[0]] }]))
    t.eq('only the revalidated disjoint patch is ruled out', subset.files.slice(0, 6).map(f => used.has(f)), [true, false, true, true, true, true])
    t.ok('a different landed revision reads its own patch', used.has(alternate))
    t.eq('the delivered timeline stays complete', match.delivered.map(d => d.runId), subset.runs.map(r => r.runId))
    t.eq('only a content match earns attribution', match.perCommit.tree.explained, [subset.paths[0]])
    const source = subset.sources[0]
    const linked = await commitDeliveries({
      sources: [{ ...source, own: false, translate: rel => rel === 'file-1' ? 'framework/a' : null }],
      commits: [{ sha: 'tree', paths: ['framework/a'] }], readAt: () => async () => ({ mode: '100644', sha1: oid })
    })
    t.eq('the translated path can qualify the patch on another checkout', linked.perCommit.tree.explained, ['framework/a'])
    t.eq('a linked project only lists the delivery carried by its commit', linked.delivered.map(d => d.runId), [subset.runs[1].runId])

    await consecutiveTrees(t, root)

    t.section('a file replaced mid-read never populates the cache')
    const saved = await fs.readFile(files[0])
    await fs.writeFile(files[0], Buffer.concat([saved, Buffer.from('\n')]))
    const stale = await guarded([files[0]], async (file, next) => {
      const result = await next()
      await fs.writeFile(file, saved)
      return result
    }, compare)
    t.eq('mixed versions cannot explain the first path', stale.perCommit.tree.explained, paths.slice(1))
    t.eq('the restored version can be read again', (await compare()).perCommit.tree.explained, paths)

    t.section('two simultaneous readers share file versions and retain the same order')
    const seenFiles = new Map()
    for (const [i, file] of files.entries()) await fs.writeFile(file, patch(paths[i]) + '\n\n')
    let open = 0
    let max = 0
    const both = await guarded(files, async (file, next) => {
      seenFiles.set(file, (seenFiles.get(file) ?? 0) + 1)
      open++
      max = Math.max(open, max)
      try { await turn(); return await next() } finally { open-- }
    }, () => Promise.all([compare(), compare()]))
    t.eq('no duplicate reads or unbounded extra pool', [max <= limit, open, seenFiles.size, Math.max(...seenFiles.values())], [true, 0, files.length, 1])
    t.eq('identical inputs give identical lists', both[0], both[1])
    t.eq('all files still accounted for', both[1].perCommit.tree.explained, paths)

    t.section('read failure stays unknown and is retried on the next reading')
    await fs.writeFile(files[0], patch(paths[0]) + '\n\n\n')
    const unreadable = await guarded([files[0]], async () => { throw new Error('test refusal') }, compare)
    t.eq('no attribution for the unreadable file', unreadable.perCommit.tree.explained, paths.slice(1))
    t.eq('no failure is memoized', (await compare()).perCommit.tree.explained, paths)
  } finally { await fs.rm(root, { force: true, recursive: true }) }
}
