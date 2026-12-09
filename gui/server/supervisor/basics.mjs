// Small values of the run supervisor: the statuses that count as live, its errors, and the id of a run home.

/** Statuses that claim a run is being driven by some process right now. */
export const LIVE_STATUSES = ['preflighting', 'pending', 'running', 'stopping']

export const err = (status, message, detail = {}) =>
  Object.assign(new Error(message), { status, ...detail })

/**
 * A start refused for what holds the issue, the project or a model right now.
 * It says nothing about the launch's inputs and the identical start can pass once
 * that clears, so the start gate neither guards it nor keeps the attempt's charge.
 */
// A full verification run home's id (issues.js HOME_PATTERN, runs of the cycle) or a cycle home's (CYCLE_HOME_PATTERN,
// the Full verification playbook runs an entrance started): never an issue.
export const HOME_PATTERN = /^verification-\d{4}-\d{2}-\d{2}(-cycle)?$/

export const occupied = (message, detail = {}) => err(409, message, { started: false, retryable: true, ...detail })
