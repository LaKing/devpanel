// The same decision serves GET run, the panel and the locked Resume operation.
// Before extensionDenied was recorded, reviewRounds already held each seat's
// substantial findings. A restart window and a plan loop have separate scores.
export function resumeRequirement (run) {
  if (run.status !== 'blocked' || run.blockedReason !== 'rounds-exhausted') return null
  const denied = run.extensionDenied
  const window = run.windowResetAfter ?? -1
  const rounds = (run.reviewRounds ?? []).filter(r => (r.window ?? -1) === window)
  const phase = denied?.phase ?? rounds.at(-1)?.phase ?? run.phase?.id
  const loop = rounds.filter(r => r.phase === phase)
  const last = loop.at(-1)
  if (!phase || last?.approved) return null
  const weights = denied?.weights ?? loop.map(r => (r.blocking ?? []).length + (r.checksFailed || r.operatorContinued ? 1 : 0))
  const reopened = denied?.reopened ?? []
  if (weights.length < 3 && !reopened.length) return null
  const best = weights.length > 1 ? Math.min(...weights.slice(0, -1)) : null
  if (!reopened.length && weights.at(-1) < best) return null
  return { phase, window, round: denied?.round ?? last?.round ?? weights.length - 1, weights, best, reopened }
}

export function resumeStrategy (requirement, input) {
  if (!requirement) return null
  const field = value => typeof value === 'string' ? value.trim() : ''
  const change = field(input?.change)
  const test = field(input?.test)
  if (!change || !test || change === test || change.length > 2000 || test.length > 2000) {
    throw Object.assign(new Error('Review progress stalled. Provide strategy.change (what will change) and strategy.test (which test will demonstrate progress) as separate non-empty texts of up to 2000 characters each.'), {
      status: 422, code: 'RESUME_STRATEGY_REQUIRED', detail: requirement
    })
  }
  return { ...requirement, change, test }
}
