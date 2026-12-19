import fs from 'node:fs/promises'
import path from 'node:path'
import { poolDirectory } from '../server/runtime/module-locks.mjs'
import { beginTesting, claimContents, endTesting, standingClaims, usableRecord } from '../server/runtime/stored-results.mjs'

export const name = 'stored results release claims and roll back preparation before a test starts'

export default async function (t) {
  const pool = 'stored-results-cleanup'
  const root = poolDirectory(pool)
  const items = ['a', 'b', 'c'].map(name => ({ module: '@c/' + name, dir: path.join(root, name), checksum: name }))

  t.section('a journal error after the waiting drive acquires its contents')
  const first = await claimContents([items[0]], { holder: 'first' })
  const fault = new Error('cannot record end of wait')
  const stop = new AbortController()
  let next
  const waiting = claimContents(items, {
    holder: 'waiting',
    onWait: async ({ phase }) => {
      if (phase !== 'end') return
      // Another drive is already waiting on the newly acquired set.
      next = claimContents([items[1]], { holder: 'next', signal: stop.signal })
      throw fault
    }
  })
  first.release()
  t.eq('the original error reaches the caller', await waiting.catch(error => error === fault), true)
  const watchdog = setTimeout(() => stop.abort(), 2000)
  const acquired = await next.finally(() => clearTimeout(watchdog))
  t.ok('the next drive acquired its content', Boolean(acquired))
  acquired?.release()
  t.eq('every content was released', standingClaims(), [])

  t.section('a stop during the final journal write')
  const held = await claimContents(items, { holder: 'active' })
  const cancelled = claimContents(items, {
    holder: 'stopping',
    signal: stop.signal,
    onWait: ({ phase }) => { if (phase === 'end') stop.abort() }
  })
  held.release()
  t.eq('no test may start after the stop', await cancelled, null)
  t.eq('the stopping drive released the whole set', standingClaims(), [])

  t.section('a malformed state file in a batch with another drive already testing')
  const other = await beginTesting(pool, [items[0]], { runId: 'other' })
  const dir = path.join(root, 'content')
  const states = async () => Promise.all((await fs.readdir(dir)).map(async name => {
    const file = path.join(dir, name)
    return { file, ...JSON.parse(await fs.readFile(file, 'utf8')) }
  }))
  try {
    const seed = await beginTesting(pool, [items[1]], { runId: 'seed' })
    await endTesting(pool, [items[1]], seed, new Map(), { runId: 'seed' })
    const broken = (await states()).find(s => s.module === items[1].module).file
    const original = await fs.readFile(broken)
    await fs.writeFile(broken, '{')
    try {
      const error = await beginTesting(pool, items, { runId: 'failed' }).catch(error => error)
      t.ok('preparation reports the bad file', error instanceof SyntaxError)
      t.eq('the unreadable state is untouched', await fs.readFile(broken, 'utf8'), '{')
    } finally { await fs.writeFile(broken, original) }
    // Queue behind any writes on the same files, including a late sibling.
    await Promise.all(items.map(item => usableRecord(pool, item)))
    const after = await states()
    t.eq('only the original drive is marked', after.flatMap(s => s.testing.map(mark => mark.id)), [other])
    t.eq('a test that never began voided nothing', after.flatMap(s => s.voided), [])

    t.section('a module becomes unreadable while a drive runs')
    const drive = { runId: 'running' }
    const mark = await beginTesting(pool, items, drive)
    const saved = await fs.readFile(broken)
    await fs.writeFile(broken, '{')
    try {
      const voids = new Map([[items[2].module, { reason: 'failed', remove: false }]])
      const error = await endTesting(pool, items, mark, voids, drive).catch(error => error)
      t.ok('the cleanup error is reported', error instanceof SyntaxError)
    } finally { await fs.writeFile(broken, saved) }
    const last = (await states()).find(s => s.module === items[2].module)
    t.eq('a later module still settles its failure', [last.testing, last.voided.map(v => v.reason)], [[], ['failed']])
    await endTesting(pool, [items[1]], mark, new Map(), drive)
  } finally {
    await endTesting(pool, [items[0]], other, new Map(), { runId: 'other' })
    await fs.rm(root, { force: true, recursive: true })
  }
}
