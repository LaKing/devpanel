// Supervisor summary: the authoritative `remaining` budget block.
import { concurrentStarts } from '../supervisor-starts.mjs'

/** One window's ceilings beside what it holds, each as used/limit/remaining. */
function windowAllowance (limits, held, rolls) {
  const spent = held.committedUsdMicros >= Math.round(limits.usd * 1e6)
  const allowance = (used, limit, consequence) => ({
    used, limit, remaining: Math.max(0, limit - used),
    ...(used >= limit ? { exhausted: true, consequence } : {})
  })
  return {
    rollsOver: rolls,
    starts: allowance(held.starts, limits.starts, `no further run start until ${rolls}`),
    usd: {
      committed: held.committedUsd, limit: limits.usd,
      remaining: Math.max(0, Math.round((limits.usd * 1e6 - held.committedUsdMicros)) / 1e6),
      // Part of `committed`: this share is tokens times a price, not a reported cost.
      ...(held.estimatedUsdMicros ? { estimated: held.estimatedUsd } : {}),
      ...(spent ? { exhausted: true, consequence: `nothing further is admitted until ${rolls}, priced or not` } : {})
    },
    unpricedRuns: allowance(held.unpricedRuns, limits.unpricedRuns, `no further run without a configured maxCostUsd until ${rolls}`),
    unpricedCalls: allowance(held.unpricedCalls, limits.unpricedCalls, `no further model call whose price the provider does not report, until ${rolls}`),
    ...(held.unknownCalls ? { unknownCalls: held.unknownCalls } : {})
  }
}

/** Authoritative remaining budget, with a scope for each independent limit. */
export function remainingBudget (state, { policy = { active: false }, usage = null, wakeCalls = null } = {}) {
  const startsByIssue = {}
  for (const [key, used] of Object.entries(state.startsByIssue ?? {})) startsByIssue[key] = Math.max(0, state.limits.maxStartsPerIssue - used)
  /*
   * Every allowance says used, limit AND remaining, in that shape.
   *
   * A bare number under a key called "remaining" is not unambiguous enough: a
   * supervisor read `remaining.starts: 0` as "none used, so two available", told
   * the operator there was room, and built a risk tradeoff on top of the wrong
   * number. The reading was wrong, but a payload that makes it possible is a
   * payload to fix. A triple cannot be read backwards, and `exhausted` states the
   * consequence in words rather than leaving it to arithmetic.
   */
  const allowance = (used, limit, consequence) => ({
    used, limit: limit ?? null,
    remaining: limit == null ? null : Math.max(0, limit - used),
    ...(limit != null && used >= limit ? { exhausted: true, consequence } : {})
  })
  return {
    scope: 'calls, starts and starts per issue: this session (Start and restart resume it; only an operator\'s New session begins a fresh one); concurrency: live runs plus unresolved reservations',
    scopes: { maxCalls: 'session', maxRuns: 'session', maxStartsPerIssue: 'project/issue, this session', maxConcurrent: 'live runs and launch reservations' },
    reading: 'Each allowance is {used, limit, remaining}. remaining 0 means no further attempt is possible, whatever used says.',
    calls: allowance(state.calls ?? 0, state.limits.maxCalls, 'no further model call this session; the activation stops until an operator raises maxCalls on Start or begins a New session'),
    // Session limits always decide. Where a spending policy is active the
    // windows below decide as well; they bound calendar spending, not sessions.
    starts: allowance(state.starts ?? 0, state.limits.maxRuns,
      'every run start is refused, on every project, until an operator raises maxRuns on Start or begins a New session'),
    ...(policy.active
      ? {
          policy: {
            decides: policy.policy.enforceAllowances === true,
            accountingOnly: policy.policy.enforceAllowances !== true,
            instruction: policy.policy.enforceAllowances === true ? 'Configured allowances gate admission.' : 'Cost and calendar totals are reporting only. Continue work regardless of these totals; only provider quota errors establish account exhaustion.',
            perWakeCalls: allowance(wakeCalls ?? 0, policy.policy.perWakeCalls, 'this event chain ends; the next event starts a new one with its own allowance'),
            windows: usage && policy.policy.enforceAllowances !== true ? { day: usage.day, month: usage.month } : usage
              ? {
                  day: windowAllowance(policy.policy.daily, usage.day, 'the next UTC day'),
                  month: windowAllowance(policy.policy.monthly, usage.month, 'the next UTC month')
                }
              : null
          }
        }
      : { policy: { decides: false, reason: policy.reason ?? 'no spending policy is configured', note: 'only the session limits gate admission' } }),
    startsPerIssue: state.limits.maxStartsPerIssue,
    startsUsedByIssue: state.startsByIssue ?? {},
    startsRemainingByIssue: startsByIssue,
    concurrent: { used: concurrentStarts(state), limit: state.limits.maxConcurrent ?? null },
    activationStarts: state.activationStarts ?? 0,
    history: state.history ? { ...state.history, role: 'accounting', decides: false } : null,
    note: 'An issue absent from startsUsedByIssue has all startsPerIssue remaining. history is what earlier sessions used; it decides nothing.'
  }
}
