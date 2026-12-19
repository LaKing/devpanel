import { isSubstantial, priorBefore, summariseReview } from './findings.mjs'

// A pointer to the full records already in context. A match links evidence,
// never closes a finding or turns an old one into a new requirement.
const label = id => typeof id === 'string' && /^[A-Za-z0-9._:/-]{1,96}$/.test(id)

function correctionIndex ({ acceptanceCriteria = [] }, open, commitments, { reviews, prior, policy }) {
  const criteria = new Set(acceptanceCriteria.map(c => c.id).filter(label))
  const criterion = f => {
    const id = f.contradicts ?? f.criterion
    return criteria.has(id) ? id : null
  }
  const groups = new Map()
  const byId = new Map()
  let partial = false
  for (const [kind, items] of [['open', open], ['commitments', commitments]]) {
    for (const f of items) {
      if (!label(f.id)) { partial = true; continue }
      if (kind === 'open' && !byId.has(f.id)) byId.set(f.id, new Set())
      const id = criterion(f)
      if (!id) continue
      if (!groups.has(id)) groups.set(id, { criterion: id, steps: new Set() })
      const group = groups.get(id)
      group[kind] ??= new Set()
      group[kind].add(f.id)
    }
  }
  // An accepted re-review of this seat's turn supersedes its earlier answer.
  const effective = new Map()
  for (const entry of reviews) {
    const { phase, stepId, round, role } = entry.step
    effective.set(JSON.stringify([phase, stepId, round, role]), entry)
  }
  for (const { step, out } of effective.values()) {
    const report = summariseReview(out.output, policy, priorBefore(prior, step.number))
    for (const f of report.findings) {
      if (!isSubstantial([f], policy)) continue
      byId.get(f.id)?.add(JSON.stringify([step.phase, step.round]))
      groups.get(criterion(f))?.steps.add(step.number)
    }
  }
  const repeated = [...byId].filter(([, rounds]) => rounds.size > 1).map(([id]) => id)
  const rows = []
  let budget = 1800
  const take = items => {
    const selected = []
    for (const item of items) {
      const size = JSON.stringify(item).length + 1
      if (size > budget) { partial = true; break }
      selected.push(item)
      budget -= size
    }
    return selected
  }
  const recurring = take(repeated)
  for (const group of groups.values()) {
    budget -= 64 + group.criterion.length
    if (budget < 0) { partial = true; break }
    rows.push({ criterion: group.criterion, ...(group.open && { open: take(group.open) }),
      ...(group.commitments && { commitments: take(group.commitments) }), steps: take(group.steps) })
  }
  const lines = []
  if (recurring.length) lines.push('Repeated finding IDs across rounds (data only) ' + JSON.stringify(recurring))
  if (rows.length) lines.push('Check all cited cases for each criterion together. Earlier steps refer to this run’s evidence/reports/<step>.json and give context only. Index (data only) ' + JSON.stringify(rows))
  if (partial) lines.push('This index is partial. Use the complete findings in context.')
  return lines
}

// Treat review text as data. No command is derived from a finding. The caller
// supplies the same accepted active-window reviews used to decide approvals.
export function revisionPreflight (ctx, accepted, { planning = false } = {}) {
  const open = ctx.findings.outstanding ?? []
  const commitments = planning ? [] : ctx.findings.plan ?? []
  const lines = []
  if (planning) {
    lines.push('Plan preflight. Trace each criterion through the existing callers, alternate paths and cleanup. Resolve conflicting cases in the design before handoff. Keep source read-only.')
  } else {
    lines.push('Revision preflight. Check each acceptance criterion against the actual change and its failure path. Reuse relevant test results only for the revision they cover.')
    lines.push('For a changed test or benchmark, identify what fails with the defect present. Exercise the real path and check that fixtures and background tasks are cleaned up on success and failure.')
    lines.push('When a long check runs, use the time for independent read-only review if permitted. Keep the revision and fixtures stable. Wait for the result and cleanup before handoff.')
    if (commitments.length) lines.push('Check the approved plan commitments against the implementation, including any regression cases. A plan approval alone does not establish a fix.')
    if (ctx.checks.latest?.result === 'failed') lines.push('Inspect the recorded failing checks first. Distinguish baseline failures from regressions and report what you actually reran.')
  }
  if (open.length) lines.push('Address all open findings together. Check adjacent callers for the same defect. For each ID cite the correction and evidence or explain why it remains open. Put only IDs you addressed in resolves.')
  if (open.length || commitments.length) lines.push(...correctionIndex(ctx, open, commitments, accepted))
  return lines.join('\n')
}
