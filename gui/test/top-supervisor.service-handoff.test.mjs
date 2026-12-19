import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createHandoffRecorder, readHandoff } from '../server/handoffs.mjs'

export const name = 'top-level supervisor — the real service measures the coding start a person asked for with its own participants'

/*
 * The service itself (top-supervisor-service.mjs) over the real issue storage, configuration and handoff recorder: one
 * triaged issue, a person's refused request that seats a model on hold, and a model that never acts.
 */
export default async function (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-service-handoff-'))
  const issuesDir = path.join(root, 'issues'), projectsDir = path.join(root, 'projects'), harnessDir = path.join(root, 'harness')
  const project = 'p-project', id = '2026-01-09-a', triage = '2026-01-09T00-00-00-000Z-triage', HELD = 'sonnet-5-5'
  let service = null
  try {
    const runDir = path.join(issuesDir, project, id, 'runs', triage)
    await fs.mkdir(path.join(projectsDir, project), { recursive: true })
    await fs.mkdir(harnessDir); await fs.mkdir(runDir, { recursive: true })
    await fs.writeFile(path.join(harnessDir, 'claude.mjs'), 'export const invoke = async (args) => ({ session: args.session ?? { id: \'s\' }, response: JSON.stringify({ message: \'waiting\', action: null }), usage: { costUsd: 0 } })\n')
    await fs.writeFile(path.join(issuesDir, project, id, 'issue.json'), JSON.stringify({ name: 'A', status: 'open', openedAt: '2026-01-08T00:00:00.000Z',
      sizing: { runId: triage, at: '2026-01-09T00:50:00.000Z', recommendedPlaybook: 'prompt', affectedModules: [], autonomy: { verdict: 'autonomous' } } }))
    await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify({ runId: triage, status: 'completed', outcome: null, startedAt: '2026-01-09T00:00:00.000Z', endedAt: '2026-01-09T01:00:00.000Z',
      workspace: { isolation: 'worktree', path: null, state: 'removed' }, participants: {}, steps: [], revisions: [], approvals: [], checkResults: [], outstandingFindings: [], budgets: { limits: {}, used: {} }, failures: [], playbook: { id: 'triage' } }))
    await fs.writeFile(path.join(runDir, 'resolved-playbook.json'), JSON.stringify({ participants: {}, runOptions: { autoStart: false } }))

    // Suites share this process: the variables stand only while the modules that read them load (as top-supervisor.idle-reads does).
    const during = async (values, load) => {
      const saved = Object.keys(values).map((key) => [key, process.env[key]])
      Object.assign(process.env, values)
      try { return await load() } finally { for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value }
    }
    const { topSupervisorService } = await import('../server/top-supervisor-service.mjs')
    const issues = await during({ DEVPANEL_ISSUES_DIR: issuesDir, DEVPANEL_PROJECTS_DIR: projectsDir }, () => import(`../server/issues.js?service-handoff=${Date.now()}`))
    const recorder = createHandoffRecorder({ issuesDir }), readings = []
    const handoffs = { ...recorder, observe: (reading) => { readings.push(reading); return recorder.observe(reading) } }
    await recorder.request({ project, issueId: id, by: 'operator', playbook: 'prompt', runOptions: { participants: { worker: { model: HELD } } } })
    const supervisor = { isActive: () => false, liveCheckSince: () => null, checkoutHolder: async () => null, deliveryActions: {},
      availability: { check: async (model) => model === HELD ? { exhaustedUntil: null } : null, recordExhausted: async () => {} } }
    service = await during({ DEVPANEL_HARNESS_DIR: harnessDir }, () => topSupervisorService({ issues, supervisor, emit: () => {}, changed: () => {}, handoffs, codingPlaybook: async (playbook) => playbook === 'prompt', pollMs: 60_000 }))
    await service.start({ model: 'opus-5-5', message: 'wait', limits: { maxCalls: 5, maxRuns: 5, maxConcurrent: 3, maxStartsPerIssue: 5 } })
    for (const end = Date.now() + 25_000; !readings.length && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20))
    await recorder.settled()

    t.section('a person\'s request through the service\'s own reading')
    const fact = readings[0]?.recommended[`${project}/${id}`]
    t.eq('the recommendation\'s own models are free', [fact?.playbook, fact?.held], ['prompt', []])
    t.eq('the request is read as it was asked for, held by the model it seats', [fact?.operator?.playbook, fact?.operator?.runOptions, fact?.operator?.facts?.held?.length], ['prompt', { participants: { worker: { model: HELD } } }, 1])
    const last = (await readHandoff(issuesDir, project, id))?.segments.at(-1)
    t.eq('and its waiting is written down as that', [last?.primary, last?.secondary], ['model-held', ['start-refused']])
  } finally {
    await service?.shutdown?.().catch(() => {})
    await fs.rm(root, { recursive: true, force: true })
  }
}
