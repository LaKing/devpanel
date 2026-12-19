/*
 * Temporary refusals of automatic starts as they were written before a refusal kept `retryable` (auto-start.mjs):
 * `{by, code: null, message}`, so only the message says what refused. This table recognises those records and
 * nothing else. Its texts are its own, frozen: they are what is on disk, not what the code throws today, so they
 * never follow a message that is reworded and are never shared with the place that throws it. A record written now
 * carries a boolean `retryable` and does not reach this file.
 *
 * Pure, and it starts nothing: a recognised record only lets the ready queue offer the issue again.
 */

const GATE = ['supervisor'], EITHER = ['supervisor', 'run-supervisor']
const ID = '[A-Za-z0-9][A-Za-z0-9._-]*'

const TEMPORARY = [
  { kind: 'concurrency', by: GATE, text: /^Concurrent-run limit reached, including pending launch reservations$/ },
  { kind: 'concurrency', by: GATE, text: /^Refused by concurrent: \d+ of \d+ concurrent slots are held\. Refused until a run finishes\.$/ },
  { kind: 'spending-window', by: GATE, text: /^Refused by daily\.(?:usd|starts|unpricedRuns): [^\n]+\. Refused until the next UTC day\.$/ },
  { kind: 'spending-window', by: GATE, text: /^Refused by monthly\.(?:usd|starts|unpricedRuns): [^\n]+\. Refused until the next UTC month\.$/ },
  { kind: 'supervisor-inactive', by: GATE, text: /^Supervisor (?:is stopping or finishing; no further starts|stopping|stopped before launch)$/ },
  { kind: 'supervisor-inactive', by: GATE, text: /^The supervisor is (?:stopped|stopping|finishing|recovery-required|active|working); it starts nothing automatically$/ },
  { kind: 'shutdown', by: EITHER, text: /^the server is shutting down$/ },
  { kind: 'issue-busy', by: EITHER, text: /^a run is already (?:being started|active) for this issue$/ },
  { kind: 'checkout-held', by: EITHER, text: new RegExp(`^this run cannot share the project with the live run of issue ${ID} \\(an in-place run holds the checkout; release runs keep the staging or deployment target\\); wait for it to finish$`) },
  { kind: 'model-held', by: EITHER, text: new RegExp(`^model ${ID} \\(${ID}\\) is exhausted until \\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z(?: \\(assumed hold\\))?: [^\\n]+\\. Wait, choose another model, or clear the record\\.$`) }
]

// Who the catch that wrote the record names: the supervisor's gate for its own triage, the run supervisor for an operator's.
const ORIGIN = { supervisor: 'supervisor', operator: 'run-supervisor' }

/** The kind of temporary refusal an old record without a code states, or null when this table does not know it. */
export function legacyTemporaryRefusal (record) {
  const refusal = record?.refusal
  if (record?.decision !== 'start' || record.startedRunId || !refusal) return null
  if (typeof refusal.retryable === 'boolean' || refusal.code !== null || typeof refusal.message !== 'string') return null
  if (!refusal.by || refusal.by !== ORIGIN[record.launchedBy]) return null
  return TEMPORARY.find((entry) => entry.by.includes(refusal.by) && entry.text.test(refusal.message))?.kind ?? null
}
