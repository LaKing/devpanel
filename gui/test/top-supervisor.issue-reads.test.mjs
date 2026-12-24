import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { supervisorIssueReads } from '../server/top-supervisor/issue-reads.mjs'

export const name = 'Supervisor detail reads across archive and restore'
export default async function (t) {
  const project = 'example-project', issueId = '2026-03-01-example', runId = 'run-1'
  const a = { project, issueId, runId, check: '001', command: 'unit', step: '003', name: 'response.md' }
  const summary = { runId, status: 'blocked', playbook: 'implementation', blockedReason: 'checks-repeated' }
  const packed = { id: issueId, project, archived: true, packed: true, path: null, steps: [], archive: { runs: [summary] } }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-reading-'))
  const current = { ...packed, packed: false, path: dir, steps: [{ path: dir, number: '003', files: [{ name: 'response.md' }, { name: 'photo.png' }] }] }
  let issue = packed, details = 0, files = 0
  const reads = supervisorIssueReads({
    getIssue: async () => issue,
    readStepFile: async (project, id, step, name) => {
      if (issue.packed) throw Object.assign(Error('no folder'), { packed: true })
      files++
      if (name === 'long') return { bytes: Buffer.alloc(200001) }
      return { bytes: await fs.readFile(path.join(dir, name)) }
    }
  }, async () => {
    details++
    return { timeline: [{ number: 3, role: 'reviewer' }] }
  })
  try {
    const archived = await reads.getIssue(project, issueId)
    t.eq('the summary keeps its run history', [archived.issue.packed, archived.runs[0].runId, archived.runs[0].blockedReason], [true, runId, 'checks-repeated'])
    t.ok('it describes what is readable', archived.detail.includes('get_run') && archived.detail.includes('Restore'))
    for (const action of ['getStep', 'getCheckLog', 'getFile']) {
      const error = await reads[action](a).then(() => null, e => e)
      t.eq(action + ' on a bundle has an actionable answer', [error?.status, error?.code, error?.message.includes('Restore')], [409, 'ISSUE_PACKED', true])
    }
    t.eq('no detail read with a null path', [details, files], [0, 0])
    issue = current
    await fs.writeFile(path.join(dir, 'response.md'), 'answer')
    const active = await reads.getIssue(project, issueId)
    t.eq('an archived folder is still readable', active.reports.map(r => [r.name, r.text]), [['response.md', 'answer']])
    t.eq('step read after restoration', (await reads.getStep(a)).response, 'answer')
    t.eq('unknown step', await reads.getStep({ ...a, step: '008' }).catch(e => e.status), 404)
    t.eq('attachment', (await reads.getFile(a)).text, 'answer')
    t.eq('large file', await reads.getFile({ ...a, name: 'long' }).catch(e => e.status), 413)
    t.eq('other file errors pass through', await reads.getFile({ ...a, name: 'absent' }).catch(e => e.code), 'ENOENT')
    const folder = path.join(dir, 'runs', runId)
    await fs.mkdir(path.join(folder, 'checks/001'), { recursive: true })
    await fs.writeFile(path.join(folder, 'checks/001/unit.log'), 'checked')
    await fs.writeFile(path.join(folder, 'run.json'), JSON.stringify({ ...summary, checkResults: [
      { dir: 'checks/001', result: 'passed', commands: [{ id: 'unit', log: 'unit.log', exitCode: 0 }] }
    ] }))
    t.eq('check logs are available again', (await reads.getCheckLog(a)).text, 'checked')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}
