import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { engineGitEnv, readGitIdentity } from '../server/runtime/engine-git.mjs'
import { captureIntegrity, integrityChanges } from '../server/runtime/integrity.mjs'
import { sourceTarget } from '../server/runtime/source-delivery.mjs'

export const name = 'Git identity — one metadata read, unchanged tracked paths, flags and pointer evidence'
const exec = promisify(execFile)

export default async function (t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-identity-'))
  try {
    for (const dir of ['work tree', 'work\ntree']) {
      t.section('directory ' + JSON.stringify(dir))
      const cwd = await fs.realpath(tmp).then(base => path.join(base, dir))
      const git = async (...args) => (await exec('git', args, { cwd, env: engineGitEnv() })).stdout
      await fs.mkdir(cwd)
      await git('init', '-q')
      t.ok('a missing HEAD still rejects the capture', await captureIntegrity({ path: cwd }).then(() => false, () => true))
      const odd = 'modified\tname\nkept'
      await fs.writeFile(path.join(cwd, odd), 'original')
      await git('add', '--', odd)
      await git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
      const head = (await git('rev-parse', '--verify', 'HEAD')).trim()
      const gitDir = path.join(cwd, '.git')
      let reads = 0
      const identity = await readGitIdentity(args => { reads++; return git(...args) })
      t.eq('matches the separate observations', identity, { gitDir, commonDir: gitDir, head })
      t.eq('only an ambiguous delimiter requires separate queries', reads, dir.includes('\n') ? 4 : 1)
      const target = await sourceTarget(cwd)
      t.eq('the delivery target is unchanged', [target.path, target.repository, target.head], [cwd, gitDir, head])
      await git('update-index', '--add', '--cacheinfo', '160000,' + head + ',dep')
      const before = await captureIntegrity({ path: cwd })
      await git('update-index', '--assume-unchanged', '--', odd)
      await git('update-index', '--skip-worktree', '--', 'dep')
      const after = await captureIntegrity({ path: cwd })
      t.eq('the exact flagged listing is retained', after.repository.index, await git('ls-files', '--stage', '-v', '-z'))
      t.eq('the lower-case tag and tab inside a name preserve the tracked path', after.trackedPaths, [odd])
      t.eq('the flagged gitlink is still a commit pointer', after.entries.find(e => e.path === 'dep')?.mode, 'gitlink')
      const delta = integrityChanges(before, after)
      t.eq('an index-only change remains visible', [delta.changed, delta.index, delta.head, delta.paths], [true, true, false, []])
    }
  } finally { await fs.rm(tmp, { recursive: true, force: true }) }
}
