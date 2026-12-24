// Sidecars include old versions of these optional arrays.
const rowsOf = value => Array.isArray(value) ? value : []
const nameOf = value => typeof value === 'string' && value.trim() && value.length <= 200 && !/[\u0000-\u001f]/.test(value)

// A terminal failure's last deciding check, not earlier failures since fixed.
// The same name on two runs is a signal to investigate, never an exemption.
export function blockingTests (run) {
  if (!['blocked', 'failed'].includes(run?.status) || run.delivery?.completedAt || run.landed) return []
  const last = rowsOf(run.checkHistory).at(-1)
  const check = rowsOf(run.checkResults).at(-1)
  const current = rowsOf(run.revisions).at(-1)?.fingerprint
  const useHistory = Boolean(last && (!check || last.dir === check.dir || last.revision !== check.revision))
  const decisive = useHistory ? last : check
  if (!decisive || (decisive.gating ?? decisive.result) !== 'failed' ||
      (current && decisive.revision !== current) || decisive.inconclusive) return []
  const names = new Map()
  const matching = check && decisive.revision === check.revision && decisive.dir === check.dir
  const rows = rowsOf(decisive.namedFailures)
    .concat(matching ? rowsOf(check.modules?.selftestFailures) : [],
      matching ? rowsOf(check.baselineComparison?.selftest?.newFailures) : [])
  for (const f of rows) {
    if (f?.fromAnswer || f?.modules || !nameOf(f?.test) || /(^|\/)\([a-z-]+\)$/.test(f.test) ||
        (f.module != null && !nameOf(f.module))) continue
    const module = f.module ?? null
    names.set(JSON.stringify([module, f.test]), { module, test: f.test })
  }
  return [...names.values()]
}

export function recurringTests (entries, limit = 8) {
  const tests = new Map()
  for (const { project, issue, runId, blocking = [], at } of entries) {
    if (!project || !issue || !runId) continue
    for (const row of rowsOf(blocking)) {
      if (!nameOf(row?.test) || (row.module != null && !nameOf(row.module))) continue
      const { module = null, test } = row
      const key = JSON.stringify([project, module, test])
      let group = tests.get(key)
      if (!group) {
        group = { project, module, test, runs: new Set(), issues: new Set(), last: null }
        tests.set(key, group)
      }
      group.issues.add(issue)
      group.runs.add(runId)
      const timestamp = typeof at === 'string' ? at : ''
      if (!group.last || timestamp > group.last.at) group.last = { issue, runId, at: timestamp }
    }
  }
  return [...tests.values()].filter(g => g.runs.size > 1)
    .sort((a, b) => b.runs.size - a.runs.size || b.last.at.localeCompare(a.last.at) || a.test.localeCompare(b.test))
    .slice(0, limit).map(g => ({ ...g, runs: g.runs.size, issues: g.issues.size }))
}
