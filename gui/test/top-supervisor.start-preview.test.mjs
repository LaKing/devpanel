import { startPreviews } from '../server/top-supervisor.mjs'
import { preview } from '../server/runs-api.mjs'
import { summarisePreview } from '../server/supervisor-summary.mjs'
import { sandbox } from './helpers.mjs'

export const name = 'Supervisor — automatic triage handoffs and displayed previews use the same start inputs'

export default async function (t) {
  const configRoot = await sandbox()
  const project = 'devpanel-project'
  const issue = { id: 'a', project, name: 'Change', status: 'open', steps: [] }
  const reads = []
  const issues = {
    getIssue: async (id, key, options) => {
      reads.push([id, key, options.settle])
      if (key !== issue.id) throw new Error('gone')
      return issue
    }
  }
  const { autoStartPreview, resolveStart } = startPreviews({ issues, configRoot })
  const inputs = a => a.ok ? [a.configHash, a.limits.budgets] : a.errors
  for (const playbook of ['plan-and-implement', 'prompt', 'unknown']) {
    const row = { project, issueId: issue.id, playbook, runOptions: {} }
    const raw = await preview(playbook, { configRoot, project: { id: project }, issue, runOptions: {} })
    const displayed = summarisePreview(raw)
    const result = await autoStartPreview(row)
    t.eq(playbook + ' resolves only when the playbook exists', result.ok, playbook !== 'unknown')
    t.eq(playbook + ' same digest, spending limits or errors', inputs(result), inputs(displayed))
    if (result.ok) {
      t.eq('only the fields the gate uses', Object.keys(result).sort(), ['configHash', 'limits', 'ok'])
      const fresh = await resolveStart(row)
      t.eq('fresh reading agrees at admission', fresh.resolved.configHash, result.configHash)
    }
  }
  const gone = await autoStartPreview({ project, issueId: 'gone', playbook: 'prompt' }).then(() => null, e => e.message)
  t.eq('a vanished issue stops the handoff', gone, 'gone')
  t.eq('one read-only check for each request', reads, ['a', 'a', 'a', 'gone'].map(id => [project, id, false]))
}
