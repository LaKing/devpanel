import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import YAML from 'yaml'

import { loadConfig, resolvePlaybook } from '../server/config/load.mjs'
import { gitWorktreeProvider, inPlaceProvider, startRun, worktreeDiffDelivery } from '../server/runtime/launch.mjs'
import { baselineOf, candidateProjection, fingerprint } from '../server/runtime/fingerprint.mjs'
import { candidateDiff, candidatePaths } from '../server/runtime/diff.mjs'
import { generatedFiles, generatedRule } from '../server/runtime/generated-files.mjs'
import { revisionPaths } from '../server/runtime/path-overlap.mjs'
import { cleanupFixtures, engineFixture, scriptFor } from './fakes/fixture.mjs'
import { sandbox, errorMatching } from './helpers.mjs'

export const name = 'generated files — a project rule capture, review and delivery apply alike (workspace.generatedFiles)'

const run = promisify(execFile)
const NL = String.fromCharCode(10)
const MARKER = '@generated skill-linker'
const RULE = [{ under: ['.agents/skills', '.claude/skills'], marker: MARKER, reason: 'copies a SessionStart hook writes' }]
const CHUNK = 64 * 1024
const temps = []
const temp = async (p) => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p))); temps.push(d); return d }
const marked = (body = '') => `---${NL}name: x${NL}---${NL}<!-- ${MARKER} -->${NL}${body}`
const write = async (root, rel, text) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), text) }
/** A file of `size` bytes whose `marker` starts at byte `at`. */
const padded = (marker, at, size) => { const m = Buffer.from(marker, 'utf8'); return Buffer.concat([Buffer.alloc(at, 'x'), m, Buffer.alloc(size - at - m.length, 'y')]) }
const patchPaths = (patch) => [...new Set([...patch.matchAll(/^diff --git a\/(.+) b\//gm)].map((m) => m[1]))].sort()
const changedOf = (fp) => fp.entries.filter((e) => e.status !== 'unchanged').map((e) => e.path).sort()

const COPIES = ['.agents/skills/a/SKILL.md', '.agents/skills/b/SKILL.md', '.claude/skills/a/SKILL.md', '.claude/skills/big/SKILL.md']
// Retained names that read as globs would match a sibling: `[draft]` matches `a`, `[x]` matches `x` (auditor-1-05).
const DRAFT = '.agents/skills/[draft]/SKILL.md'
const GONE = 'lib/[x]/f.txt'

/** A project whose base tracks two marked SKILL.md files under an ignored directory, and a worktree of it. */
async function candidate () {
  const projectPath = await temp('generated-proj-')
  const git = (...args) => run('git', ['-C', projectPath, ...args])
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.email', 't@example.invalid')
  await git('config', 'user.name', 'T')
  await write(projectPath, '.gitignore', ['.claude/skills/', '.agents/skills/*', '!.agents/skills/keep/', 'generated.txt', ''].join(NL))
  await write(projectPath, 'source.txt', 'original' + NL)
  await write(projectPath, '.claude/skills/tracked/SKILL.md', marked('tracked'))
  await write(projectPath, '.claude/skills/unindexed/SKILL.md', marked('tracked too'))
  await write(projectPath, GONE, 'removed by the author' + NL)
  await write(projectPath, 'lib/x/f.txt', 'kept' + NL)
  await git('add', '-A')
  await git('add', '--force', '.claude/skills/tracked/SKILL.md', '.claude/skills/unindexed/SKILL.md')
  await git('commit', '-qm', 'base')
  const runDir = await temp('generated-run-')
  await fs.mkdir(path.join(runDir, 'artifacts'), { recursive: true })
  const created = await gitWorktreeProvider.create({ projectPath, runId: 'r1', root: await temp('generated-ws-') })
  const baseline = await baselineOf(created.path)
  const ws = { ...created, ...generatedRule({ generatedFiles: RULE }, created) }
  const w = created.path
  // What a session's hook writes, and what the author changes.
  await write(w, '.claude/skills/a/SKILL.md', marked('a'))
  await write(w, '.agents/skills/a/SKILL.md', marked('a'))
  await write(w, '.agents/skills/b/SKILL.md', marked('b'))
  await write(w, DRAFT, 'an unmarked draft' + NL)
  await fs.rm(path.join(w, GONE))
  await fs.mkdir(path.join(w, '.claude/skills/big'), { recursive: true })
  await fs.writeFile(path.join(w, '.claude/skills/big/SKILL.md'), padded(MARKER, CHUNK - 5, 2 * 1024 * 1024))
  await write(w, '.claude/skills/plain/SKILL.md', 'no marker here' + NL)
  await write(w, '.agents/skills/keep/SKILL.md', marked('kept'))
  await write(w, 'generated.txt', marked('outside'))
  await write(w, '.claude/skills/tracked/SKILL.md', marked('tracked, changed'))
  await write(w, '.claude/skills/unindexed/SKILL.md', marked('taken out of the index, changed'))
  await run('git', ['-C', w, 'rm', '--cached', '--quiet', '.claude/skills/unindexed/SKILL.md'])
  await fs.symlink('a/SKILL.md', path.join(w, '.claude/skills/link'))
  await write(w, 'source.txt', 'changed' + NL)
  return { projectPath, runDir, ws, baseline }
}

const fp = (c, ws = c.ws) => fingerprint(c.ws.path, { baseCommit: c.ws.baseCommit, baseline: c.baseline, projection: candidateProjection(ws) })

export default async function (t) {
  try {
    t.section('1. the fixture: what Git ignores')
    const c = await candidate()
    {
      const ignored = async (rel) => run('git', ['-C', c.ws.path, 'check-ignore', '-q', rel]).then(() => true, () => false)
      t.eq('the copies, the unmarked files and generated.txt are ignored; keep/ is not',
        await Promise.all(['.claude/skills/a/SKILL.md', '.agents/skills/b/SKILL.md', '.claude/skills/plain/SKILL.md', DRAFT, 'generated.txt', '.agents/skills/keep/SKILL.md'].map(ignored)),
        [true, true, true, true, true, false])
      t.ok('the symlink resolves to a marked copy (auditor-1-06)', (await fs.readFile(path.join(c.ws.path, '.claude/skills/link'), 'utf8')).includes(MARKER))
      t.eq('the rule is recorded for a git-worktree run', c.ws.generatedFiles, RULE)
    }

    t.section('2. capture: the marked, ignored, untracked copies are not in the revision (AC1)')
    const withRule = await fp(c)
    {
      t.eq('the fingerprint names what it left out', withRule.generated, COPIES)
      t.ok('none of them is an entry', !withRule.entries.some((e) => COPIES.includes(e.path)))
      t.ok('the 2 MiB copy, its marker across a 64 KiB chunk boundary, is left out too (auditor-1-01)', withRule.generated.includes('.claude/skills/big/SKILL.md'))
      const without = await fingerprint(c.ws.path, { baseCommit: c.ws.baseCommit, baseline: c.baseline, projection: { ...candidateProjection({ ...c.ws, generatedFiles: undefined }), exclude: (rel) => COPIES.includes(rel) } })
      t.eq('it is the fingerprint of the same tree without the copies', withRule.fingerprint, without.fingerprint)
      const status = (rel) => withRule.entries.find((e) => e.path === rel)?.status
      t.eq('kept as before: unmarked, not ignored, outside, tracked, symlink to a marked copy, author edits (AC4)',
        ['.claude/skills/plain/SKILL.md', DRAFT, '.agents/skills/keep/SKILL.md', 'generated.txt', '.claude/skills/tracked/SKILL.md', '.claude/skills/link', 'source.txt', GONE].map(status),
        ['added', 'added', 'added', 'added', 'modified', 'added', 'modified', 'deleted'])
    }

    t.section('3. a project without the rule is handled as before (AC4)')
    {
      const plain = { ...c.ws, generatedFiles: undefined }
      const before = await fp(c, plain)
      t.ok('every copy is an added entry', COPIES.every((rel) => before.entries.some((e) => e.path === rel && e.status === 'added')))
      t.eq('and nothing is named as left out', before.generated, undefined)
      const text = (await candidateDiff(c.ws.path, { baseCommit: c.ws.baseCommit, gitDir: c.ws.gitDir, fenceStubs: c.ws.fenceStubs, maxBytes: Infinity })).text
      t.ok('the review patch shows them, marked as ignored', COPIES.every((rel) => text.includes(`# ${rel}: matched by an ignore rule`)))
    }

    t.section('4. review: the patch and the overlap paths leave out the same files (AC2, AC3)')
    const diff = await candidateDiff(c.ws.path, { baseCommit: c.ws.baseCommit, gitDir: c.ws.gitDir, fenceStubs: c.ws.fenceStubs, generated: c.ws.generatedFiles, baseline: c.baseline, maxBytes: Infinity })
    const paths = (await candidatePaths(c.ws.path, { baseCommit: c.ws.baseCommit, gitDir: c.ws.gitDir, fenceStubs: c.ws.fenceStubs, generated: c.ws.generatedFiles, baseline: c.baseline })).sort()
    {
      t.ok('no copy has a patch section', !COPIES.some((rel) => diff.text.includes(`b/${rel}`)))
      t.ok('an ignored file outside the directories is still shown and marked (AC4)', diff.text.includes('# generated.txt: matched by an ignore rule in the worktree, yet part of the candidate and delivered'))
      t.eq('the patch sections are the fingerprint\'s changed set', patchPaths(diff.text), changedOf(withRule))
      t.eq('so are the overlap paths', paths, changedOf(withRule))
    }

    t.section('5. a path the base holds is never left out, wherever it is read (auditor-1-02)')
    {
      const rel = '.claude/skills/unindexed/SKILL.md'
      const noGuard = await generatedFiles(c.ws.path, RULE, { gitDir: c.ws.gitDir, baseline: new Map() })
      t.ok('without the baseline it would qualify: untracked in the index, ignored, marked', noGuard.has(rel))
      t.eq('with it, the fingerprint records it modified, not deleted', withRule.entries.find((e) => e.path === rel)?.status, 'modified')
      t.ok('the review patch and the overlap paths name it', patchPaths(diff.text).includes(rel) && paths.includes(rel))
      t.ok('the predicate refuses to run without a baseline', await generatedFiles(c.ws.path, RULE, { gitDir: c.ws.gitDir }).then(() => false, (e) => /baseline/.test(e.message)))
    }

    t.section('6. delivery stages exactly the approved revision (AC2, AC3)')
    {
      const patchOf = async (receipt) => fs.readFile(path.join(c.runDir, receipt.artifactRef), 'utf8')
      const given = await worktreeDiffDelivery.deliver({ action: 'worktree-diff', revision: withRule.fingerprint, fingerprint: withRule, baseCommit: c.ws.baseCommit,
        baseline: c.baseline, workspacePath: c.ws.path, workspace: c.ws, runDir: c.runDir, gitDir: c.ws.gitDir ?? null })
      t.eq('the reconstruction is the revision', [given.reconstruction.verified, given.reconstruction.fingerprint], [true, withRule.fingerprint], given.reconstruction.detail)
      const patch = await patchOf(given)
      t.eq('the patch touches the fingerprint\'s changed set, the review\'s and the overlap\'s paths', [patchPaths(patch), patchPaths(patch)], [changedOf(withRule), paths])
      t.ok('the ignored file outside the directories is delivered (AC4)', patch.includes('b/generated.txt'))
      t.ok('names that read as globs stage only themselves: the unmarked draft and the removal, not their siblings (auditor-1-05)',
        patch.includes(`b/${DRAFT}`) && patch.includes(`b/${GONE}`) && !patch.includes('b/.agents/skills/a/SKILL.md') && !patch.includes('b/lib/x/f.txt'))
      for (const action of ['worktree-diff', 'commit']) {
        const receipt = await worktreeDiffDelivery.deliver({ action, revision: withRule.fingerprint, fingerprint: null, baseCommit: c.ws.baseCommit,
          baseline: c.baseline, workspacePath: c.ws.path, workspace: c.ws, runDir: c.runDir, gitDir: c.ws.gitDir ?? null })
        t.eq(`${action} without a given fingerprint verifies (auditor-1-03)`, receipt.reconstruction.verified, true, receipt.reconstruction.detail)
        t.eq(`${action}: its patch is the changed set, no copy in it`, patchPaths(await patchOf(receipt)), changedOf(withRule))
        if (action === 'commit') {
          const { stdout } = await run('git', ['-C', c.projectPath, 'ls-tree', '-r', '--name-only', receipt.commit])
          const tree = stdout.split(NL)
          t.ok('the commit tree holds no copy, the draft, not the removed file, and the sibling it did not touch (auditor-1-05)',
            !COPIES.some((rel) => tree.includes(rel)) && tree.includes(DRAFT) && !tree.includes(GONE) && tree.includes('lib/x/f.txt'), tree.join(' '))
        }
      }
    }

    t.section('7. the marker is found by bytes across a chunk boundary, whatever its encoding (auditor-2-F3)')
    {
      const wide = 'генерирано skill-linker ✓'
      const bytes = Buffer.byteLength(wide)
      t.ok('a marker longer in bytes than in characters', bytes > wide.length, `${bytes} bytes, ${wide.length} characters`)
      await fs.mkdir(path.join(c.ws.path, '.claude/skills/wide'), { recursive: true })
      // Only its last byte is in the second chunk: a carry of characters, not bytes, would miss it.
      await fs.writeFile(path.join(c.ws.path, '.claude/skills/wide/SKILL.md'), padded(wide, CHUNK - (bytes - 1), CHUNK * 3))
      const found = await generatedFiles(c.ws.path, [{ under: ['.claude/skills'], marker: wide, reason: 'r' }], { gitDir: c.ws.gitDir, baseline: c.baseline })
      t.eq('only the file with that marker qualifies', [...found], ['.claude/skills/wide/SKILL.md'])
      await fs.rm(path.join(c.ws.path, '.claude/skills/wide'), { recursive: true })
    }

    t.section('8. the rule is recorded for git-worktree runs only; an in-place run is unchanged (auditor-1-02, auditor-2-F1)')
    {
      t.eq('git-worktree', generatedRule({ generatedFiles: RULE }, { isolation: 'git-worktree' }), { generatedFiles: RULE })
      t.eq('in-place, none, unconfigured', [generatedRule({ generatedFiles: RULE }, { isolation: 'in-place' }), generatedRule({ generatedFiles: RULE }, { isolation: 'none' }), generatedRule({}, { isolation: 'git-worktree' })], [{}, {}, {}])
      const live = await inPlaceProvider.create({ projectPath: c.ws.path })
      const recorded = { ...live, ...generatedRule({ generatedFiles: RULE }, live) }
      const read = (ws) => fingerprint(live.path, { baseline: c.baseline, projection: candidateProjection(ws) })
      const [a, b] = [await read(recorded), await read(live)]
      t.eq('an in-place workspace of a configured project fingerprints as without the rule', [a.fingerprint, a.generated], [b.fingerprint, undefined])
    }

    t.section('9. configuration: a project setting, frozen in the snapshot')
    {
      const root = await sandbox()
      const project = (workspace) => fs.mkdir(path.join(root, 'projects'), { recursive: true })
        .then(() => fs.writeFile(path.join(root, 'projects', 'devpanel-project.yaml'), YAML.stringify({ id: 'devpanel-project', workspace })))
      await project({ generatedFiles: RULE })
      const r = await resolvePlaybook('implementation', { root, projectId: 'devpanel-project' })
      t.ok('it resolves', r.ok, JSON.stringify(r.errors))
      t.eq('the snapshot carries the rule', r.resolved?.workspace.generatedFiles, RULE)
      for (const [label, rule] of [['a parent path', { ...RULE[0], under: ['../x'] }], ['the root', { ...RULE[0], under: ['.'] }], ['no marker', { under: ['.claude/skills'], reason: 'r' }]]) {
        await project({ generatedFiles: [rule] })
        const loaded = await loadConfig({ root })
        t.ok(`${label} is refused`, loaded.errors.some((e) => /devpanel-project\.yaml/.test(e.file ?? '')), JSON.stringify(loaded.errors.map((e) => e.message)))
      }
      await fs.rm(path.join(root, 'projects'), { recursive: true })
      await fs.appendFile(path.join(root, 'playbooks', 'implementation.yaml'), `workspace:${NL}  generatedFiles:${NL}    - under: [.claude/skills]${NL}      marker: '${MARKER}'${NL}      reason: r${NL}`)
      t.ok('a playbook may not declare it', errorMatching(await loadConfig({ root }), /workspace\.generatedFiles is a project setting/))
    }

    t.section('10. a run provisioned with the rule: its workspace, revision, review patch and overlap paths (auditor-2-F5)')
    {
      let engine = null
      const seen = {}
      const script = scriptFor()
      const f = await engineFixture({ script: async (turn) => {
        if (turn.stepId === 'implement') {
          const w = engine.run.workspace.path
          await write(w, '.claude/skills/a/SKILL.md', marked('a'))
          await write(w, '.agents/skills/b/SKILL.md', marked('b'))
          await write(w, 'source.txt', 'changed' + NL)
        }
        if (turn.stepId.startsWith('audit-implement') && !seen.audit) {
          const gaps = []
          seen.audit = { prompt: turn.prompt, paths: (await revisionPaths(f.issuePath, engine.run, gaps)).sort(), gaps }
        }
        return script(turn)
      } })
      await write(f.projectPath, '.gitignore', ['.claude/skills/', '.agents/skills/', ''].join(NL))
      await run('git', ['-C', f.projectPath, 'add', '-A'])
      await run('git', ['-C', f.projectPath, 'commit', '-qm', 'ignore the skill copies'])
      await fs.mkdir(path.join(f.configRoot, 'projects'), { recursive: true })
      await fs.writeFile(path.join(f.configRoot, 'projects', 'devpanel-project.yaml'), YAML.stringify({ id: 'devpanel-project', workspace: { generatedFiles: RULE } }))
      engine = await startRun({ playbookId: f.playbookId, issue: { project: 'devpanel-project', id: f.issue.id, name: f.issue.name, openedOn: f.issue.openedOn, path: f.issuePath },
        issuePath: f.issuePath, projectPath: f.projectPath, harnesses: f.harnesses, stepStore: f.stepStore, workspaceProvider: f.workspaceProvider,
        configRoot: f.configRoot, probe: f.probe, clock: f.clock, deliveryProvider: f.delivery })
      t.eq('provisioning froze the rule on the run\'s workspace', [engine.run.workspace.isolation, engine.run.workspace.generatedFiles], ['git-worktree', RULE])
      await engine.drive()
      const copies = ['.agents/skills/b/SKILL.md', '.claude/skills/a/SKILL.md']
      const recorded = engine.run.revisions.at(-1)
      t.ok('the auditor was given the candidate as a patch', Boolean(seen.audit?.prompt.includes('diff --git a/source.txt b/source.txt')))
      t.ok('with no copy in it', Boolean(seen.audit) && !copies.some((rel) => seen.audit.prompt.includes(rel)))
      t.eq('the overlap paths read from the retained worktree and the stored baseline', [seen.audit?.paths, seen.audit?.gaps], [['source.txt'], []])
      t.ok('the recorded revision is the one the auditor approved', Boolean(recorded) && seen.audit?.prompt.includes(recorded.fingerprint))
    }
  } finally {
    await Promise.all(temps.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})))
    await cleanupFixtures()
  }
}
