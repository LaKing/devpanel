import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { treeReader } from '../server/runtime/full-verification-snapshot.mjs'

export const name = 'full verification — change list reads keep the same Git evidence in batches'
const exec = promisify(execFile)

export default async function (t) {
  t.section('ordinary paths share a call, directory changes and names with pathspec syntax keep the single result')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-tree-reads-'))
  try {
    const git = async (args) => (await exec('git', args, { cwd: dir, encoding: 'utf8' })).stdout
    await git(['init', '-q'])
    await fs.mkdir(path.join(dir, 'group'))
    const paths = ['one', 'a space', 'sor\ntörés', '-options', 'tab\tkey', 'group/child', 'a?b', 'wild*', 'a[b]']
    for (const rel of paths) await fs.writeFile(path.join(dir, rel), rel)
    await fs.symlink('one', path.join(dir, 'link'))
    await git(['add', '-A'])
    const sha = (await git(['write-tree'])).trim()
    const before = treeReader(dir, { git })
    const requests = []
    const after = treeReader(dir, { git: (args) => { requests.push(args.slice(args.indexOf('--') + 1)); return git(args) } })
    const all = [...paths, 'link', 'group', 'absent']
    await after.prefetch(sha, new Set(all))
    t.eq('only literal names in the batch', requests[0], [...paths.slice(0, 6), 'link', 'group', 'absent'])
    const expected = await Promise.all(all.map((rel) => before(sha)(rel)))
    t.eq('all identities including a directory, link and missing name', await Promise.all(all.map((rel) => after(sha)(rel))), expected)
    t.eq('a regular entry shares the successful batch', requests.some((req) => req.length === 1 && req[0] === 'one'), false)
    t.eq('only a clean absence is shared', requests.some(req => req.length === 1 && req[0] === 'absent'), false)
    t.eq('the directory and its descendant were checked separately', ['group', 'group/child'].every(rel => requests.some(req => req.length === 1 && req[0] === rel)), true)
    const n = requests.length
    await after.prefetch(sha, new Set(paths))
    t.eq('every subsequent request is memoized', requests.length, n)

    t.section('a malformed or incomplete batch cannot prove absence')
    for (const bad of ['broken', '100644 blob x\tone\0', '100644 blob ' + 'a'.repeat(40) + '\tother\0']) {
      const probe = treeReader(dir, { git: async (args) => args.at(-1) === 'one' ? git(args) : bad })
      await probe.prefetch(sha, new Set(['one', 'link']))
      t.eq('single-file evidence survives a malformed batch ' + bad.length, await probe(sha)('one'), expected[0])
    }
    t.section('failed batch, exact lookup and the caller sees a real error')
    const retry = treeReader(dir, { git: async (args) => {
      if (args.at(-1) !== 'one') throw new Error('test refusal')
      return git(args)
    } })
    await retry.prefetch(sha, new Set(['one', 'link']))
    t.eq('a readable file survives a failed batch', await retry(sha)('one'), expected[0])
    await assert.rejects(retry(sha)('link'), /test refusal/)
    t.eq('the single rejection stays observable', await retry(sha)('link').then(() => null, (e) => e.message), 'test refusal')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }

  t.section('command bounds, full lengths and SHA-256 identities')
  const batches = []
  const oid = 'c'.repeat(64)
  const read = treeReader('/fixture', { git: async args => {
    const names = args.slice(args.indexOf('--') + 1)
    batches.push(names)
    return names.map(rel => '100755 blob ' + oid + '\t' + rel + '\0').join('')
  } })
  const paths = Array.from({ length: 420 }, (_, i) => 'y'.repeat(i < 220 ? 4 : 180) + i)
  const odd = ['z'.repeat(1025), ':exclude', 'dir\\entry']
  await read.prefetch('first', new Set([...paths, ...odd]))
  t.eq('each bulk invocation limits argument count and bytes', batches.every(a => a.length <= 512 && Buffer.byteLength(a.join('\0')) + 1 <= 24 * 1024), true)
  t.eq('fallback names absent from the batch requests', batches.flat().every(rel => paths.includes(rel)), true)
  t.eq('bulk requests are bounded and combine paths', batches.length > 1 && batches.length < 10, true)
  t.eq('regular executable and long hash retained', await read('first')(paths[90]), { mode: '100755', sha256: oid })
  const before = batches.length
  await read('second')(paths[90])
  t.eq('the tree identity is part of the key', batches.length, before + 1)
}
