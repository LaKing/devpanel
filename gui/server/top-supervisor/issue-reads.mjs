import { listRuns, readStepResponse } from '../runs-api.mjs'
import { readCheckLog } from '../runtime/check-log.mjs'
import { summariseIssue, summariseStep } from '../supervisor-summary.mjs'

// Packed issues keep the run list beside the archive. Detailed steps, files
// and check logs are only available once a person restores the folder.
function packedError (what) {
  return Object.assign(new Error('This issue is packed. Restore it before reading ' + what + '.'), { status: 409, code: 'ISSUE_PACKED' })
}

export function supervisorIssueReads (issues, full) {
  async function located ({ project, issueId }, what) {
    const issue = await issues.getIssue(project, issueId)
    if (issue.packed) throw packedError(what)
    return issue
  }

  return {
    async getIssue (project, issueId) {
      const issue = await issues.getIssue(project, issueId)
      if (issue.packed) {
        const summary = summariseIssue({ issue, reports: [], runs: issue.archive?.runs ?? [] })
        summary.issue.packed = true
        summary.detail = 'Use get_run for a run summary. Restore this packed issue to read steps, files and check logs.'
        return summary
      }
      const reports = []
      for (const step of issue.steps) for (const f of step.files ?? []) if (/\.(md|txt)$/i.test(f.name)) {
        const data = await issues.readStepFile(project, issueId, step.number, f.name)
        reports.push({ step: step.number, name: f.name, text: data.bytes?.toString('utf8') ?? null })
      }
      return summariseIssue({ issue, reports, runs: await listRuns(issue.path) })
    },

    async getCheckLog (a) {
      const issue = await located(a, 'check logs')
      return readCheckLog({ ...a, issuePath: issue.path })
    },

    async getStep (a) {
      const issue = await located(a, 'a step')
      const d = await full(a.project, a.issueId, a.runId, issue)
      const response = await readStepResponse(issues, a.project, a.issueId, a.step).catch(() => null)
      const step = summariseStep(d, a.step, response)
      if (!step) throw Object.assign(new Error('no step ' + a.step + ' in run ' + a.runId), { status: 404 })
      return step
    },

    async getFile (a) {
      // readStepFile also supports verification run homes. Do not require
      // an issue lookup for those or read every step to get a single file.
      const data = await issues.readStepFile(a.project, a.issueId, a.step, a.name).catch(error => {
        if (error.packed) throw packedError('a file')
        throw error
      })
      const text = data.bytes?.toString('utf8') ?? null
      if (text && text.length > 200000) throw Object.assign(new Error('file exceeds 200000 characters; read it on the panel'), { status: 413 })
      return { step: a.step, name: a.name, text }
    }
  }
}
