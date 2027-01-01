import { finderTags, reportTags } from '@/report-tags'
import { familyTags } from '@/issue-tree'

/*
 * Tags, from the issue and its newest run. Each says one thing, in words the
 * rest of the panel uses; none is a spinner next to something that will never
 * move (a run needing recovery is tagged as such, not as running).
 */
export const BLOCKED_TEXT = {
  'protocol-repair-exhausted': 'protocol failure',
  'rounds-exhausted': 'rounds exhausted',
  'budget-exhausted': 'budget exhausted',
  'closure-not-authorised': 'needs human close',
  'candidate-changed-since-approval': 'candidate drifted',
  'delivery-unverifiable': 'delivery unverifiable',
  'delivery-unavailable': 'delivery unavailable',
  'delivery-failed': 'delivery failed',
  'preflight-refused': 'preflight refused',
  'closure-conditions-unmet': 'not closeable',
  'checks-repeated': 'same tests still failing',
  'checks-inconclusive': 'base unfinished',
  'task-incomplete': 'task incomplete'
}
// What the newest closed run achieved, in its playbook's words. Never
// "resolved": only the issue's disposition says that.
export const RESULT_TEXT = { 'artifact-ready': 'patch ready', accepted: 'triaged', duplicate: 'triaged: duplicate', 'needs-information': 'needs information', 'no-findings': 'no findings' }
// Who opened it, as opened-by.mjs records it: user@host, or a panel process at the panel host.
// A reported issue names its reporter, or `report` when it came without a key (server/report.mjs).
export const VIA_TEXT = { 'follow-up': 'follow-up of', split: 'split from', inquiry: 'from inquiry', finding: 'finding of', 'full-verification': 'from full verification' }
export function opener (o) {
  if (!o) return ''
  return o.host ? `${o.user}@${o.host}` : o.user
}
export function openerTitle (o) {
  if (!o) return 'Not recorded (opened before this was kept)'
  // A full verification names its cycle, not a parent issue.
  const from = o.from ? ` · ${VIA_TEXT[o.from.via] ?? o.from.via} ${o.from.cycle ?? o.from.issueId}` : ''
  return `${opener(o)}${from}${o.derived ? ' · derived from the issue\'s own record' : ''}`
}

export function tagsFor (item) {
  if (item.ghost) return [{ key: 'ghost', text: 'not in this list', title: 'The issue these came out of: archived, an inquiry, or in another project' }]
  const tags = []
  tags.push(...reportTags(item.report, opener(item.openedBy)))
  tags.push(...finderTags(item.foundBy))
  tags.push(...familyTags(item.family))
  if (item.disposition) {
    const d = item.disposition
    tags.push({ key: 'disposition', text: d.value.replace(/-/g, ' '), color: d.value === 'resolved' ? 'success' : ['not-resolved', 'declined'].includes(d.value) ? 'error' : ['split', 'duplicate'].includes(d.value) ? 'info' : 'warning', title: `Disposition by ${d.by}: ${d.evidence}${d.openRisks?.length ? ` · ${d.openRisks.length} open risk(s)` : ''}` })
  }
  if (item.status && item.status !== 'open') tags.push({ key: 'status', text: item.status, color: item.status === 'resolved' ? 'success' : undefined, title: 'Issue status' })
  const run = item.latestRun
  if (!run) {
    if (item.hasMetadata) tags.push({ key: 'noruns', text: 'no runs', title: 'No playbook has been run on this issue' })
    return tags
  }
  if (run.recoveryRequired) tags.push({ key: 'recovery', text: 'recovery required', color: 'error', title: 'The last run was interrupted and cannot be attributed; it needs a decision' })
  else if (run.status === 'paused') tags.push({ key: 'paused', text: 'paused', color: 'info', icon: '$pause', title: 'The run is paused, waiting for a person' })
  else if (run.live) tags.push({ key: 'live', text: run.status, color: 'primary', live: true, title: 'A run is in progress' })
  else if (run.status === 'completed' && run.outcome === 'resolved') tags.push({ key: 'result', text: RESULT_TEXT[run.result] ?? run.result ?? 'completed', color: 'success', title: `${run.resultLabel ?? 'The last run reached closure'}. The issue itself is decided by its disposition.` })
  // A run landed by hand (run.landed) keeps its blocked status; its result says delivered, and that is what the row shows.
  else if (run.resultReason === 'manual-landing' || (run.result === 'delivered' && run.status !== 'completed')) tags.push({ key: 'result', text: 'delivered', color: 'success', title: `${run.resultLabel ?? 'Landed by hand'}. The issue itself is decided by its disposition.` })
  else if (run.status === 'blocked') tags.push({ key: 'blocked', text: BLOCKED_TEXT[run.blockedReason] ?? 'blocked', color: 'warning', title: `Blocked: ${run.blockedReason ?? 'no reason recorded'}` })
  else if (run.status === 'cancelled') tags.push({ key: 'cancelled', text: 'cancelled', title: 'The last run was stopped' })
  else if (run.status === 'failed') tags.push({ key: 'failed', text: 'failed', color: 'warning', title: `Failed: ${run.blockedReason ?? 'no reason recorded'}` })
  else if (run.result === 'rejected') tags.push({ key: 'rejected', text: 'rejected', title: 'Triage judged the playbook unfit for this issue' })
  else if (run.status === 'completed') tags.push({ key: 'incomplete', text: 'incomplete', title: 'The last run finished without reaching closure' })
  if (run.workspaceRetained && !run.live) tags.push({ key: 'retained', text: 'work retained', color: 'info', title: 'Undelivered work is kept in a retained worktree' })
  if (run.playbook) tags.push({ key: 'playbook', text: run.playbook, title: 'Playbook of the newest run' })
  if (run.intent) tags.push({ key: 'intent', text: run.intent, title: 'Intent of the newest run' })
  if (item.runCount > 1) tags.push({ key: 'runs', text: `${item.runCount} runs`, title: 'Runs recorded on this issue' })
  return tags
}
