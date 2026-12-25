// Small values of the top-level supervisor: its errors, run statuses, limits, and the release authorization.

export const fail = (message, status = 400) => Object.assign(new Error(message), { status })

/** The log keeps errors for errors: a refused action is a warning without a stack, anything else a fault. */
export function logActionFailure (action, e) {
  if (typeof e.status === 'number' && e.status < 500) console.warn(`supervisor action ${action.type} refused (${e.status}): ${e.message}`)
  else console.error('supervisor action failed:', e.stack ?? e.message)
}

export const live = ['pending', 'preflighting', 'running', 'stopping']

// Open, not merely live: a paused run is waiting on an answer that only this
// supervisor can give, and an unknown status is not evidence of being finished.
export const OPEN_RUN = [...live, 'paused', 'recovery-required']

export const SETTLE_INTERVAL_MS = 60_000

// Each supervisor continue had bought rounds that repeated the last one (one
// issue reached ten audit rounds); past this, the operator decides.
export const MAX_CONTINUES = 1

export const PRODUCTION_MODES = ['production', 'staging-then-production']

export const AUTHORIZATION_OPTIONS = ['Authorize', 'Decline']

/**
 * Whether a previewed start needs, and has, the operator's authorization. A
 * staging (or non-release) preview needs none. A production or
 * staging-then-production preview needs the question ask_release_authorization
 * bound to this preview, answered Authorize, every bound field still the
 * preview's, and not yet used. Anything else is refused with the reason.
 */
export function releaseAuthorization (state, previewId, preview) {
  if (!PRODUCTION_MODES.includes(preview?.release?.mode)) return { refused: null, question: null }
  const q = (state.questions ?? []).find((x) => x.authorizes?.previewId === previewId)
  if (!q) return { refused: 'A production release is the operator\'s decision: call ask_release_authorization with this previewId and start only after the operator answers Authorize' }
  const bound = q.authorizes
  const current = { previewId, project: preview.project, issueId: preview.issueId, playbook: preview.playbook, environment: preview.release.environment, mode: preview.release.mode, releaseId: preview.release.releaseId ?? null, configHash: preview.configHash }
  const differs = Object.keys(current).filter((k) => bound[k] !== current[k])
  if (differs.length) return { refused: `The operator's authorization does not match this preview (${differs.join(', ')}): preview again and ask again` }
  if (q.withdrawn) return { refused: `The request to authorize this release was withdrawn (${q.withdrawn.reason}); ask again if it is still wanted` }
  if (!q.answer) return { refused: 'Awaiting the operator\'s answer to the release authorization; start only after it arrives as Authorize' }
  if (q.answer.text === 'Decline') return { refused: 'The operator declined this release' }
  if (q.answer.text !== 'Authorize') return { refused: 'The release authorization was not answered Authorize' }
  if (bound.usedBy) return { refused: 'This authorization already started a run; preview again and ask again for another release' }
  return { refused: null, question: q }
}

/** The supervisor's own failures in a row (a reply it could not read, a call that failed) before the activation ends on its own account; between them it waits, doubling. */
export const MAX_OWN_FAILURES = 5

// Prompts kept beside the state (keepPrompt): how long, and how often the directory is looked through.
export const PROMPT_KEEP_DAYS = 14

export const PROMPT_PRUNE_EVERY = 50

export const OWN_FAILURE_MAX_MS = 600_000

/** Consults one session may ask (the supervisor's own and the plain wording of reserved questions); a New session renews it. */
export const MAX_CONSULTS = 40
