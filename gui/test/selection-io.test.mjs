import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { bindSourceOwners } from '../server/runtime/owner-delivery.mjs'
import { copySelection, exclusionTest, ownerEntries } from '../server/runtime/selection-io.mjs'
import { exportProject, walkSelection, ruleSources, selectionState } from '../server/runtime/selection.mjs'

export const name = 'bounded snapshot I/O — identical selection, independent copies, ordered owner records'

export default async function (t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'selection-io-')))
  try {
    const root = path.join(dir, 'framework')
    const app = path.join(dir, 'app')
    const out = path.join(dir, 'out')
    for (const p of [root, app, out]) await fs.mkdir(p)
    const git = (...args) => promisify(execFile)('git', ['-C', root, ...args])
    await git('init', '-q')
    const rulesRepo = path.join(dir, 'rules')
    await fs.mkdir(path.join(rulesRepo, 'lib', 'hidden', 'sub'), { recursive: true })
    await fs.mkdir(path.join(rulesRepo, 'lib', 'visible'), { recursive: true })
    await fs.mkdir(path.join(rulesRepo, 'lib', '.hidden'), { recursive: true })
    const at = (...args) => promisify(execFile)('git', ['-C', rulesRepo, ...args])
    await at('init', '-q')
    await fs.writeFile(path.join(rulesRepo, '.gitignore'), 'lib/hidden/\n')
    for (const dir of ['lib', 'lib/hidden', 'lib/hidden/sub', 'lib/visible', 'lib/.hidden']) {
      await fs.writeFile(path.join(rulesRepo, dir, '.gitignore'), 'generated\n')
    }
    await at('add', '-f', 'lib/hidden/.gitignore')
    for (const rel of ['.', 'lib', 'lib/visible']) {
      const [owner] = await walkSelection({ linkPath: 'module', resolved: path.join(rulesRepo, rel), onFile () {} })
      t.eq('the full listing gives the same ignore hashes as the dedicated glob at ' + rel, owner.rules, await ruleSources(rulesRepo, rel))
    }
    {
      const ownerRules = new Map()
      const config = path.join(dir, 'ignore rules')
      await fs.writeFile(config, 'unused\n')
      await at('config', 'core.excludesFile', config)
      const links = [['first', rulesRepo, 'lib/visible'], ['second', rulesRepo, 'lib/.hidden'], ['third', root, '.']]
      const owners = (await Promise.all(links.map(async ([linkPath, repo, rel]) => {
        const resolved = path.join(repo, rel)
        await fs.symlink(resolved, path.join(app, linkPath))
        return walkSelection({ linkPath, resolved, ownerRules, onFile () {} })
      }))).flat()
      t.eq('only the two owner-wide inputs are read once per worktree', ownerRules.size, 2)
      for (const [i, [, repo, rel]] of links.entries()) {
        t.eq('the linked directory keeps its own rules ' + i, owners[i].rules, await ruleSources(repo, rel))
      }
      const state = () => selectionState({ sourcePath: app, symlinks: { materialized: links.map(([link]) => link), selection: { owners } } })
      t.eq('identical inputs are fresh and match the original records', (await state()).changed, [])
      await fs.appendFile(path.join(rulesRepo, '.git', 'info', 'exclude'), 'ignored-first\n')
      await fs.writeFile(config, 'ignore-second\n')
      await fs.writeFile(path.join(rulesRepo, 'lib/visible/.gitignore'), 'ignored-child\n')
      t.eq('the next pass detects both common inputs and only its own subdirectory change', (await state()).changed, [
        'first: lib/visible/.gitignore', 'first: :info/exclude', 'first: :core.excludesFile:' + config,
        'second: :info/exclude', 'second: :core.excludesFile:' + config
      ])
      const moved = path.join(dir, 'other rules')
      await fs.rename(config, moved)
      await at('config', 'core.excludesFile', moved)
      t.ok('the next lookup discovers a changed path too', (await state()).changed.includes('second: :core.excludesFile:' + moved))
      for (const [link] of links) await fs.unlink(path.join(app, link))
    }

    const paths = ['.hidden', 'a', 'b', 'module.js', 'node_modules', 'other/node_modules/a',
      'nested/a', 'nested/.hidden', '@tools/a', '@tools/a/child', '@tools/aa', 'cached/', 'a/b/c', 'n/a/b', 'A']
    const patterns = ['.hidden', 'a', 'a/**', '**/node_modules', 'nested', '@tools/a', '*.{js,mjs}',
      'n/*/b', 'a/**/c', 'cached/', './/', '../dir', '[ab]', '!(b)', '@(a|b)', 'A', 'a*']
    const differences = []
    for (const pattern of patterns) {
      const selected = exclusionTest([pattern])
      for (const rel of paths) {
        const reference = path.matchesGlob(rel, pattern) || path.matchesGlob(rel, pattern + '/**')
        if (selected(rel) !== reference) differences.push([pattern, rel])
      }
    }
    t.eq('literal paths and globs use the same semantics as Node', differences, [])

    const links = ['seats', 'assets', 'modules']
    for (const link of links) {
      const source = path.join(root, link)
      await fs.mkdir(source)
      await fs.symlink(source, path.join(app, link))
    }
    const symlinks = { escaping: links.map(p => ({ path: p, target: path.join(root, p) })), materialized: links }
    let reads = 0
    const bind = () => bindSourceOwners(app, symlinks, async owner => ({ path: owner, index: ++reads }))
    const bound = await bind()
    t.eq('the order of the links survives concurrent owner lookup', bound.map(x => x.path), links)
    t.eq('one index read per owner', bound.map(x => x.owner?.index), [1, 1, 1])
    t.eq('no reuse across bindings', (await bind()).map(x => x.owner?.index), [2, 2, 2])
    await fs.unlink(path.join(app, links[1]))
    await fs.symlink(path.join(root, links[0]), path.join(app, links[1]))
    t.eq('every link is still checked', (await bind()).map(x => Boolean(x.owner)), [true, false, true])

    const file = path.join(root, 'assets', 'one')
    await fs.writeFile(file, 'a', { mode: 0o755 })
    await fs.writeFile(path.join(root, 'assets', 'two'), 'b')
    await git('add', '.')
    const rows = Array.from({ length: 140 }, (_, i) => ({ full: file, dest: 'folder/' + i }))
    const files = []
    for await (const { full, dest } of ownerEntries(root, rows)) files.push([dest, full])
    t.eq('metadata batches preserve order across boundaries', files.map(([dest]) => dest), rows.map(x => x.dest))
    await copySelection(out, files, () => {})
    t.eq('every path is copied once', (await fs.readdir(path.join(out, 'folder'))).length, files.length)
    t.eq('the executable bit is preserved', (await fs.stat(path.join(out, 'folder/97'))).mode & 0o777, 0o755)
    await copySelection(out, [['repeat', file], ['repeat', path.join(root, 'assets', 'two')]], () => {})
    t.eq('repeat destinations use the original order', await fs.readFile(path.join(out, 'repeat'), 'utf8'), 'b')
    let calls = 0
    const stopped = await copySelection(out, files, () => { calls++; throw Error('stopped') }).catch(e => e)
    t.eq('a stop prevents any further dispatch', [stopped.message, calls], ['stopped', 1])

    const external = path.join(dir, 'unowned')
    await fs.mkdir(external)
    await fs.writeFile(path.join(external, 'one'), 'outside')
    await fs.rename(path.join(root, 'assets'), path.join(dir, 'old-assets'))
    await fs.symlink(external, path.join(root, 'assets'))
    const selected = []
    const error = await walkSelection({ linkPath: 'shared', resolved: root,
      authorize: ({ resolved }) => { if (resolved === external) throw Error('refused') },
      onFile: rel => selected.push(rel)
    }).catch(e => e)
    t.eq('a new nested link still needs authorization', error.message, 'refused')
    t.eq('no shadowed index entry reaches the callback', selected, [])
    const exported = await exportProject({ projectPath: root, target: path.join(dir, 'export') })
    t.eq('read-only exports keep the link and skip both tracked descendants', [exported.links, exported.beyondLinks], [1, 2])
    t.eq('export never writes through a link', await fs.readFile(path.join(external, 'one'), 'utf8'), 'outside')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}
