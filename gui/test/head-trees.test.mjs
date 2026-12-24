import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { cleanupSandboxes, sandbox } from './helpers.mjs'
import { previewRun } from '../server/runtime/preview.mjs'
import { summarisePreview } from '../server/supervisor-summary.mjs'
import { gitWorktreeProvider, worktreeDiffDelivery } from '../server/runtime/launch.mjs'
import { baselineOf, fingerprint } from '../server/runtime/fingerprint.mjs'
import { destinationFingerprint } from '../server/runtime/source-delivery.mjs'
import { inspectLaunchState } from '../server/supervisor-launch-state.mjs'
import { buildReadyQueue, freedSince, queueObservation, shownQueue, startId } from '../server/ready-queue.mjs'
import { inspectHeadTrees, treeProblems, usesHeadTrees } from '../server/runtime/head-trees.mjs'
import { EngineFence } from '../server/runtime/engine/fence.mjs'
import { launchPreconditions } from '../server/launch-preconditions.mjs'

export const name = 'project coding HEAD trees preserve interactive work'

export default async function (t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dp-head-tree-')))
  const projectPath = path.join(root, 'project')
  const module = 'modules/private'
  const git = async (...args) => (await promisify(execFile)('git', ['-C', projectPath, ...args])).stdout.trim()
  const write = (rel, text) => fs.writeFile(path.join(projectPath, rel), text)
  const read = (dir, rel) => fs.readFile(path.join(dir, rel), 'utf8').catch(() => null)
  try {
    await fs.mkdir(path.join(projectPath, module), { recursive: true })
    await git('init', '-q', '-b', 'main')
    await git('config', 'user.name', 'test')
    await git('config', 'user.email', 'test@localhost')
    await write('app', 'v1')
    await write(module + '/code', 'old')
    await write(module + '/secret', 'excluded')
    await git('add', '-A')
    await git('commit', '-qm', 'one')
    const tree = { path: module, tree: await git('rev-parse', 'HEAD:' + module) }
    const policy = { codingHeadTrees: [tree], repository: 1, selection: 1, base: 'working-tree', excludes: [module + '/secret'], store: path.join(root, 'panel-store') }
    const options = { projectPath, workspace: policy, configHash: 'cfg' }
    t.ok('no parent traversal', treeProblems([{ ...tree, path: '../outside' }]).length > 0)
    t.ok('no overlapping trees', treeProblems([tree, { ...tree, path: 'modules' }]).length > 0)
    t.ok('no tooling mount inside', treeProblems([tree], [{ target: module + '/dep' }]).length > 0)
    await write('app', 'live')
    await write(module + '/code', 'unpublished')
    await git('add', module + '/code')
    await write(module + '/code', 'editing')
    await write(module + '/extra', 'interactive')
    const queue = async (policy, extra = {}) => buildReadyQueue({
      issuesByProject: { p: [module, module + '-other'].map((m, i) => ({
        id: 'issue' + i, status: 'open', priority: i ? 'normal' : 'urgent', sizing: { affectedModules: [m] }
      })) },
      codingTrees: { p: { ...await inspectHeadTrees(projectPath, policy), byDefault: usesHeadTrees(policy) } },
      state: { campaign: null, focus: [], starts: 0, limits: { maxConcurrent: 1, maxRuns: 10 } },
      eligibleSince: {}, ...extra
    })
    const configRoot = await sandbox(async dir => {
      await fs.mkdir(path.join(dir, 'projects'), { recursive: true })
      await fs.writeFile(path.join(dir, 'projects/devpanel-project.yaml'), JSON.stringify({
        id: 'devpanel-project', workspace: { base: 'working-tree', codingHeadTrees: [tree] }
      }))
    })
    const preview = (playbookId = 'implementation', runOptions = {}) => previewRun({ configRoot, playbookId, runOptions,
      project: { id: 'devpanel-project', path: projectPath }, issue: { name: 'Change', sizing: { affectedModules: [module] } } })
    const peek = await preview()
    t.ok('the preview names the conflict before a probe', peek.prerequisites?.some(p => p.kind === 'head-tree' && p.detail.includes(module)), JSON.stringify(peek.errors))
    t.eq('an analysis ignores the coding trees', (await preview('analysis')).codingTrees, undefined)
    t.eq('an explicit head base needs no coding projection', (await preview('implementation', { base: 'head' })).codingTrees, undefined)
    const held = await queue(policy)
    const blocked = held.rows[0]
    t.eq('only slot goes to the first startable issue', [held.next?.id, held.nextBatch.map(q => q.id)], ['issue1', ['issue1']])
    t.eq('the pinned issue is visible with its reason and no eligible time', [blocked.state, blocked.blockedBy[0].kind, blocked.blockedBy[0].module, !!blocked.eligibleSince], ['blocked', 'head-tree', module, false])
    t.eq('the original defaults apply only to coding runs on the working tree', (await queue({ ...policy, base: 'head' })).next?.id, 'issue0')
    const at = '2026-03-01T10:00:00Z'
    const alternative = await queue(policy, {
      refused: { 'p/issue0': { at, playbook: 'implementation', coding: true, earlier: [{ at, playbook: 'analysis' }] } },
      requested: { 'p/issue0': { [startId('implementation')]: { coding: true, usesHeadTrees: true }, [startId('analysis')]: { coding: false } } }
    })
    t.eq('a read-only alternative can still take the slot', [alternative.next?.refusedStart?.playbook, alternative.next?.otherStarts?.[0]?.blockedBy], ['analysis', ['head-tree']])
    const overridden = await queue(policy, { recommended: { 'p/issue0': { playbook: 'implementation', coding: true, usesHeadTrees: false } } })
    t.eq('an explicit workspace that does not use pins stays eligible', overridden.next?.id, 'issue0')
    const before = await inspectLaunchState(options)
    t.eq('only pinned untracked files', before.changes?.untrackedPaths, 0)
    t.eq('the supervisor sees a protected module before launch', (await inspectLaunchState({ ...options, affectedModules: [module] })).code, 'HEAD_TREE_CONFLICT')
    t.eq('a known conflict refuses before a probe', (await launchPreconditions({ ...options, affectedModules: [module] })).code, 'HEAD_TREE_CONFLICT')
    t.eq('sibling modules can still start', await launchPreconditions({ ...options, affectedModules: [module + '-other'] }), null)
    await write(module + '/extra', 'still editing')
    t.eq('edits inside the tree leave the key alone', (await inspectLaunchState(options)).key, before.key)
    t.eq('strict mode accepts these changes', await launchPreconditions({ ...options, workspace: { ...policy, allowUntracked: false } }), null)
    await write('modules/private-other', 'sibling')
    t.eq('a sibling remains subject to strict mode', (await launchPreconditions({ ...options, workspace: { ...policy, allowUntracked: false } }))?.code, 'UNTRACKED_BASE')
    const runId = 'isolated'
    const runDir = path.join(root, runId)
    await fs.mkdir(path.join(runDir, 'artifacts'), { recursive: true })
    const ws = await gitWorktreeProvider.create({ projectPath, runId, root, policy })
    t.eq('pin recorded', ws.base.headTrees?.[0]?.tree, tree.tree)
    t.eq('committed bytes', await read(ws.path, module + '/code'), 'old')
    t.eq('untracked stays behind', await read(ws.path, module + '/extra'), null)
    t.eq('normal exclusions still apply', await read(ws.path, module + '/secret'), null)
    t.eq('sibling materialized', await read(ws.path, 'modules/private-other'), 'sibling')
    t.eq('rest of the working tree present', await read(ws.path, 'app'), 'live')
    const spec = await EngineFence.prototype.fenceSpec.call({
      hostFence: () => ({ mode: 'fence' }), toolingMounts: () => ({}), snapshot: { fence: { namespace: 1 } }, run: { workspace: ws }
    }, { tooling: { writesCode: true } })
    t.ok('directory bound after writable parent', spec.entries.includes(path.join(ws.path, module)))
    const baseline = await baselineOf(ws.path)
    const capture = () => fingerprint(ws.path, { baseCommit: ws.baseCommit, baseline })
    const original = await capture()
    t.eq('same projection for delivery', (await destinationFingerprint(ws, baseline)).fingerprint, original.fingerprint)
    await write(module + '/code', 'later')
    t.eq('concurrent edits are isolated', (await destinationFingerprint(ws, baseline)).fingerprint, original.fingerprint)
    await write('app', 'drift')
    t.ok('unrelated drift remains visible', (await destinationFingerprint(ws, baseline)).fingerprint !== original.fingerprint)
    await write('app', 'live')
    const deliver = async () => {
      const fp = await capture()
      return worktreeDiffDelivery.deliver({ action: 'apply-to-source', revision: fp.fingerprint, fingerprint: fp,
        baseCommit: ws.baseCommit, baseline, workspacePath: ws.path, workspace: ws, runDir, label: 'test' })
    }
    await fs.writeFile(path.join(ws.path, module, 'code'), 'forbidden')
    t.eq('changed pinned file blocks delivery before publication', await deliver().then(() => null, e => e.code), 'HEAD_TREE_CONFLICT')
    await fs.writeFile(path.join(ws.path, module, 'code'), 'old')
    await fs.writeFile(path.join(ws.path, 'app'), 'delivered')
    const receipt = await deliver()
    t.ok('unrelated change delivered ' + JSON.stringify(receipt.application), receipt.application?.verified)
    t.eq('new version installed', await read(projectPath, 'app'), 'delivered')
    t.eq('interactive files left alone', await read(projectPath, module + '/code'), 'later')
    t.eq('index unchanged', await git('show', ':' + module + '/code'), 'unpublished')
    await git('commit', '-qm', 'owner committed')
    t.eq('an old pin cannot be used after commit', await destinationFingerprint(ws, baseline).then(() => null, e => e.code), 'HEAD_TREE_UNAVAILABLE')
    t.eq('new runs see normal working tree again', (await inspectLaunchState(options)).changes?.untrackedPaths, 2)
    const changed = await preview()
    t.ok('the launch dialog warns about local files after expiry', changed.prerequisites?.some(p => p.kind === 'head-tree-expired' && p.status === 'warning' && p.detail.includes(module)))
    t.eq('the supervisor preview carries the same expiry', summarisePreview(changed).codingTrees?.expired, [module])
    const released = await queue(policy)
    t.eq('the next queue reports expiry, with the old conflict gone', [shownQueue(released).expiredHeadTrees, released.next?.id], [[{ project: 'p', path: module }], 'issue0'])
    t.eq('the change wakes a waiting supervisor once', freedSince(queueObservation(held), released)?.freed, [{ project: 'p', reason: 'head-tree-released' }])
    t.eq('expiry remains visible in launch readiness', (await inspectLaunchState(options)).changes.expiredHeadTrees, [module])
    t.eq('starts for this module resume automatically', await launchPreconditions({ ...options, affectedModules: [module] }), null)
    const updated = { ...policy, codingHeadTrees: [{ ...tree, tree: await git('rev-parse', 'HEAD:' + module) }] }
    await fs.rename(path.join(projectPath, module), path.join(root, 'away'))
    await fs.symlink(path.join(root, 'away'), path.join(projectPath, module))
    const unreadable = await queue(updated)
    t.eq('an unverifiable projection cannot occupy a slot', [unreadable.next, unreadable.nextBatch, unreadable.rows[0].blockedBy[0].kind], [null, [], 'start-unverified'])
    t.eq('refuse a replacement link before probes', (await launchPreconditions({ projectPath, workspace: updated }))?.code, 'HEAD_TREE_UNAVAILABLE')
  } finally {
    await cleanupSandboxes()
    await fs.rm(root, { recursive: true, force: true })
  }
}
