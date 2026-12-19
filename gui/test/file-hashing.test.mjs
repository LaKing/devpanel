import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { baselineOf, fingerprint, treeIdentity } from '../server/runtime/fingerprint.mjs'
import { hashFiles } from '../server/runtime/hash-files.mjs'
import { orderedReads } from '../server/runtime/ordered-reads.mjs'

export const name = 'large-tree fingerprints — the background reader and the serial reader produce the same evidence'

export default async function (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-hashing-'))
  const rels = Array.from({ length: 520 }, (_, i) => 'input-' + i)
  try {
    await orderedReads(rels, 8, rel => fs.writeFile(path.join(dir, rel), rel === 'input-0' ? Buffer.alloc(140000, 193) : rel))
    await fs.writeFile(path.join(dir, 'empty'), '')
    await fs.symlink('../missing-target', path.join(dir, 'link'))
    await fs.mkdir(path.join(dir, 'nested/.git'), { recursive: true })
    const serial = await baselineOf(dir, { concurrency: 1 })
    const baseline = await baselineOf(dir)
    t.ok('the regular files all have different content', new Set(rels.map(rel => baseline.get(rel))).size === rels.length)
    t.eq('all hashes in walk order', [...baseline], [...serial])
    t.eq('all modes in walk order', [...baseline.modes], [...serial.modes])
    await fs.chmod(path.join(dir, 'input-1'), 0o755)
    await fs.unlink(path.join(dir, 'input-2'))
    await fs.writeFile(path.join(dir, 'extra'), 'added')
    await fs.writeFile(path.join(dir, 'input-3'), 'edited')
    const clock = { iso: () => 'fixed' }
    for (const rule of ['exec-bit', 'posix']) {
      const options = { rule, baseline, clock, strict: true }
      const slow = await fingerprint(dir, { ...options, concurrency: 1 })
      const record = new Map()
      const fast = await fingerprint(dir, { ...options, record })
      t.eq(rule + ' entries, deletions, ownership and canonical hash', fast, slow)
      t.eq(rule + ' tree identity', treeIdentity(fast.entries), treeIdentity(slow.entries))
      t.eq('the nested repository is detected', fast.nestedGit, ['nested/.git'])
      t.eq('the symbolic link is never followed', fast.entries.find(e => e.path === 'link')?.mode, 'link')
      t.eq('no reuse through a symbolic link', record.has('link'), false)
      const reuse = { entries: record, cutoffMs: Date.now() + 1 }
      t.eq('cached and fresh reads agree', await fingerprint(dir, { ...options, reuse }), slow)
      record.get('input-0').contentHash = 'racy'
      t.eq('a racy stat forces a full read', await fingerprint(dir, { ...options, reuse: { ...reuse, cutoffMs: 0 } }), slow)
    }

    t.section('a read error fails the tree and releases the worker slot')
    const files = rels.map(rel => ({ rel, link: false }))
    const errors = await Promise.allSettled(Array.from({ length: 4 }, () => hashFiles(dir, files, { rule: 'exec-bit' })))
    t.ok('no read failure can become an empty result', errors.every(r => r.status === 'rejected' && /input-2/.test(r.reason.message)))
    t.eq('the next read succeeds', (await baselineOf(dir)).size, baseline.size)

    t.section('a large capture keeps input order, including links, executable files and a short final chunk')
    const sample = [{ rel: 'empty' }, { rel: 'input-1' }, { rel: 'input-3' }, { rel: 'link', link: true }, { rel: 'extra' }]
    const large = Array.from({ length: 9002 }, (_, index) => sample[index % sample.length])
    const expected = await hashFiles(dir, sample, { rule: 'exec-bit', concurrency: 1 })
    const rows = await hashFiles(dir, large, { rule: 'exec-bit' })
    t.eq('every position reported', rows.length, large.length)
    t.ok('every digest and mode matches the serial read', rows.every(({ mode, contentHash }, i) => {
      const want = expected[i % sample.length]
      return mode === want.mode && contentHash === want.contentHash
    }))
    const broken = [...large]
    broken[2999] = { rel: 'first-missing' }
    broken[6002] = { rel: 'later-missing' }
    const record = new Map()
    const [failure, sibling] = await Promise.allSettled([
      hashFiles(dir, broken, { rule: 'exec-bit', record }),
      hashFiles(dir, large, { rule: 'exec-bit', concurrency: 2 })
    ])
    t.ok('the earlier failing input wins even when a later chunk fails on its first read',
      failure.status === 'rejected' && failure.reason.code === 'ENOENT' && failure.reason.message.includes('first-missing'))
    t.eq('a failed capture cannot publish a partial record', record.size, 0)
    t.ok('the queued capture completes with the same evidence', sibling.status === 'fulfilled' &&
      sibling.value.length === rows.length && sibling.value.every((r, i) => r.contentHash === rows[i].contentHash && r.mode === rows[i].mode))

    t.section('parallel directory reads preserve nested traversal order and projections')
    const root = path.join(dir, 'tree')
    await fs.mkdir(path.join(root, 'a/b/c'), { recursive: true })
    await fs.mkdir(path.join(root, 'd/.git'), { recursive: true })
    await fs.mkdir(path.join(root, 'a/.git'), { recursive: true })
    for (const name of ['f', 'd/e', 'a/z', 'a/b/c/x', 'a/b/d', 'a/a']) await fs.writeFile(path.join(root, name), name)
    await fs.symlink('a/b', path.join(root, 'alias'))
    const projection = { materialize: ['alias'], exclude: rel => rel === 'a/b/d' }
    const tree = await baselineOf(root, { projection })
    t.eq('depth first, filtered, including materialized children', [...tree.keys()], ['a/a', 'a/b/c/x', 'a/z', 'alias/c/x', 'alias/d', 'd/e', 'f'])
    const read = await fingerprint(root, { baseline: tree, strict: true, projection })
    t.eq('both nested Git entries reported', read.nestedGit, ['a/.git', 'd/.git'])
    t.ok('every selected entry matches the baseline', read.entries.length === tree.size && read.entries.every(e => e.status === 'unchanged'))
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}
