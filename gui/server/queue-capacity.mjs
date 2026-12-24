import { recurringTests } from './runtime/recurring-tests.mjs'

// A bounded order of offers to preview. Reservations, module locks, holds
// and launch authority all remain with start_run.
export function capacityOffers ({ rows, eligible, lookup, modulePools, state, spending, used, canStartNow, now }) {
  const limits = state.limits ?? {}
  const room = canStartNow ? Math.max(0, Math.min(12, (limits.maxConcurrent ?? 1) - used,
    (limits.maxRuns ?? Infinity) - (state.starts ?? 0),
    spending?.active ? (spending.policy?.concurrent ?? Infinity) - used : Infinity)) : 0
  const key = row => row.project + '/' + row.id
  const recent = rows.flatMap(row => (lookup.get(key(row))?.recentCheckBlocks ?? [])
    .filter(b => Date.parse(b.at) >= now - 7 * 86400000 && Date.parse(b.at) <= now)
    .map(b => ({ ...b, project: row.project, issue: row.id })))
  const recurring = recurringTests(recent, 6)
  const repeated = new Set(recurring.map(b => b.project + '/' + b.last.issue))
  const stalled = row => row.latestRun?.blockedReason === 'checks-repeated' ||
    (repeated.has(key(row)) && ['blocked', 'failed'].includes(row.latestRun?.status))
  const choices = rows.filter(eligible).sort((a, b) => Number(stalled(a)) - Number(stalled(b)))
  const selected = []
  const claimed = new Set()
  for (const row of choices) {
    if (selected.length >= room) break
    const scope = lookup.get(key(row))?.sizing?.affectedModules ?? []
    const modules = scope.map(name => (modulePools[row.project] ?? row.project) + '/' + name)
    if (modules.some(m => claimed.has(m))) continue
    for (const m of modules) claimed.add(m)
    selected.push({ project: row.project, id: row.id, scope: modules.length ? 'sized' : 'unknown',
      ...(row.refusedStart?.playbook ? { playbook: row.refusedStart.playbook } : {}) })
  }
  return { next: room ? choices[0] ?? null : null, nextBatch: selected, ...(recurring.length ? { recurring } : {}) }
}
