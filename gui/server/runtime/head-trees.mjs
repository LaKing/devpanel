// A project can keep a directory under active development out of isolated
// coding snapshots until its next commit. The tree id is the expiry condition.
// Only plain directories in the checkout itself are eligible.
import fs from 'node:fs/promises'
import path from 'node:path'
import { gitRead, GIT_OUTPUT_LIMIT } from './working-tree.mjs'

const fail = message => { throw Object.assign(new Error(message), { code: 'HEAD_TREE_UNAVAILABLE' }) }
export const underTree = (rel, root) => rel === root || rel.startsWith(root + '/')
const overlaps = (a, b) => underTree(a, b) || underTree(b, a)

export function headTreeConflict (trees, paths) {
  return paths.find(rel => trees?.some(tree => overlaps(rel, tree.path)))
}

export function treeProblems (trees = [], mounts = []) {
  const problems = []
  for (const [i, tree] of trees.entries()) {
    if (!/^[\w@-][\w@.-]*(\/[\w@-][\w@.-]*)*$/.test(tree.path) || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree.tree)) problems.push('A coding HEAD tree needs a literal relative directory and a full Git tree id')
    if (headTreeConflict(trees.slice(0, i), [tree.path]) || mounts.some(m => overlaps(tree.path, m.target))) problems.push('Overlapping coding HEAD trees or tooling mounts at ' + tree.path)
  }
  return problems
}

export const usesHeadTrees = policy => Boolean(policy?.base === 'working-tree' && policy.codingHeadTrees?.length && policy.isolation !== 'in-place')

export const expiredHeadTrees = (policy, active) => usesHeadTrees(policy)
  ? policy.codingHeadTrees.filter(t => !active.some(a => a.path === t.path)).map(t => t.path)
  : []

export const conflictMessage = module => 'The issue names ' + module + ', which is read-only at HEAD for coding runs. Finish that work or review the issue’s module list before starting.'

// A queue reading needs only the configured trees. Read one HEAD per project,
// without scanning the working tree or spending a preflight.
export async function inspectHeadTrees (projectPath, policy) {
  if (!usesHeadTrees(policy)) return { active: [], expired: [] }
  try {
    const git = async args => (await gitRead('git', ['-C', projectPath, ...args], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: GIT_OUTPUT_LIMIT
    })).stdout
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim()
    const active = await activeHeadTrees(policy, projectPath, head, git)
    return { active, expired: expiredHeadTrees(policy, active) }
  } catch (error) {
    return { unavailable: 'Could not verify the configured coding HEAD trees. ' + error.message }
  }
}

export async function activeHeadTrees (policy, dir, head, git) {
  const trees = policy.codingHeadTrees
  if (!usesHeadTrees(policy)) return []
  const problems = treeProblems(trees, policy.tooling?.mounts)
  if (problems.length) fail(problems.join(', '))
  const active = []
  for (const tree of trees) {
    const row = await git(['ls-tree', '-z', head, '--', tree.path])
    if (row !== '040000 tree ' + tree.tree + '\t' + tree.path + '\0') continue
    let current = dir
    for (const component of tree.path.split('/')) {
      current = path.join(current, component)
      if (!await fs.lstat(current).then(s => s.isDirectory(), () => false)) fail('Expected a real directory at ' + current)
    }
    const files = (await git(['ls-tree', '-r', '-z', tree.tree])).split('\0').filter(Boolean)
    if (!files.length || files.some(row => !/^100(644|755) blob /.test(row))) fail('Coding HEAD trees must contain only regular files in ' + tree.path)
    active.push(tree)
  }
  return active
}

// A destination is checked using the same view as launch. If the owner
// committed the directory in the meantime, the old projection is invalid.
export async function verifyHeadTrees (workspace, git) {
  const trees = workspace.base?.headTrees ?? []
  if (!trees.length) return []
  const current = await activeHeadTrees({ base: 'working-tree', codingHeadTrees: trees }, workspace.source.path, 'HEAD', git)
  if (current.length !== trees.length) fail('The committed tree changed after launch. Start a new run to verify the new source.')
  return current.map(t => t.path)
}
