import { projectPath } from '../project-path.mjs'
import { resolveWithRelease, selectStagedRelease } from '../release-selection.mjs'

// A triage handoff has no reader for a rendered preview. Its only inputs to
// the gate are successful resolution, the configuration digest and the cost
// ceiling. Re-resolve at admission even if this reading has just succeeded.
export function startPreviews ({ issues, configRoot }) {
  const resolveStart = ({ project, playbook, runOptions }) =>
    resolveWithRelease(playbook, { root: configRoot, runOptions, projectId: project },
      () => selectStagedRelease({ project, projectPath: projectPath(project), listIssues: (p, o) => issues.listIssues(p, o) }))

  async function autoStartPreview (request) {
    await issues.getIssue(request.project, request.issueId, { settle: false })
    const answer = await resolveStart(request)
    if (!answer.ok) return { ok: false, errors: answer.errors }
    const { configHash, budgets } = answer.resolved
    return { ok: true, configHash, limits: { budgets } }
  }

  return { resolveStart, autoStartPreview }
}
