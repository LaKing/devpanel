import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { inspectBaseConditions, inspectLaunchState } from '../server/supervisor-launch-state.mjs'
import { gitWorktreeProvider } from '../server/runtime/launch.mjs'
import { launchPreconditions } from '../server/launch-preconditions.mjs'

export const name = 'launch conditions and the persistent retry key'

export default async function (t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-launch-conditions-'))
  const projectPath = path.join(tmp, 'checkout')
  const trace = path.join(tmp, 'git-events')
  const options = { projectPath, configHash: 'cfg', workspace: { base: 'working-tree' } }
  const git = (...args) => promisify(execFile)('git', ['-C', projectPath, ...args])
  const diffs = async () => (await fs.readFile(trace, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(e => e.event === 'start' && e.argv.includes('diff') && e.argv.includes('--binary')).length
  const prior = process.env.GIT_TRACE2_EVENT
  const stat = fs.lstat
  try {
    await fs.mkdir(projectPath)
    await git('init', '-q', '-b', 'main')
    const tracked = path.join(projectPath, 'file')
    await fs.writeFile(tracked, 'initial')
    await git('add', 'file')
    await git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'initial')
    await fs.writeFile(tracked, Buffer.from([0, 1, 2]))
    process.env.GIT_TRACE2_EVENT = trace
    const first = await inspectLaunchState(options)
    t.eq('the supervisor hashes the binary diff', await diffs(), 1)
    t.eq('the base check exposes no partial retry key', 'key' in await inspectBaseConditions(options), false)
    t.eq('an ordinary start still checks the checkout', await launchPreconditions(options), null)
    t.eq('no discarded diff', await diffs(), 1)
    await fs.writeFile(tracked, Buffer.from([0, 1, 3]))
    const second = await inspectLaunchState(options)
    t.ok('the next gate reads the entire input again', first.key && second.key && second.key !== first.key && await diffs() === 2)

    const moving = path.join(projectPath, 'untracked')
    await fs.writeFile(moving, 'x')
    const strict = { ...options, workspace: { base: 'working-tree', allowUntracked: false } }
    t.eq('readiness lists untracked inputs', (await inspectLaunchState(options)).changes, { dirtyPaths: 1, untrackedPaths: 1, untrackedSample: ['untracked'] })
    t.eq('strict snapshot refused before paid probe', (await launchPreconditions(strict)).code, 'UNTRACKED_BASE')
    t.eq('excluded input is outside the snapshot', await launchPreconditions({ ...strict, workspace: { ...strict.workspace, excludes: ['untracked'] } }), null)
    const refusal = await gitWorktreeProvider.create({ projectPath, policy: strict.workspace, root: tmp, runId: 'strict' }).catch(error => error.code)
    t.eq('the snapshot itself repeats the refusal', refusal, 'UNTRACKED_BASE')
    let changes = 0
    fs.lstat = async (file, ...rest) => {
      if (file === moving && ++changes <= 2) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return stat(file, ...rest)
    }
    const blocked = await launchPreconditions(options)
    t.eq('two unstable reads refuse preflight', [blocked?.code, changes], ['MOVING_WORKTREE', 2])
    t.eq('a stable tree may be rechecked', await launchPreconditions(options), null)
    t.eq('even the retry requested no key', await diffs(), 3)
  } finally {
    fs.lstat = stat
    if (prior === undefined) delete process.env.GIT_TRACE2_EVENT
    else process.env.GIT_TRACE2_EVENT = prior
    await fs.rm(tmp, { recursive: true, force: true })
  }
}
