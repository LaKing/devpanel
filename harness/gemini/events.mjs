// Gemini adapter: reading the runtime's event stream: the final result and the activity reported to the engine.
import { NL, lineObserver } from '../shared.mjs'
import { REJECTION_PATTERNS } from './policy.mjs'

// --- the event stream ---------------------------------------------------------

/** Every JSON line in stdout, in order; non-JSON lines are progress noise. */
function jsonLines (text) {
  const out = []
  for (const line of text.split(NL)) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try { out.push(JSON.parse(t)) } catch { /* not an event */ }
  }
  return out
}

/** The last `result` record, the fallback for what the observer may have missed. */
export function finalResult (stdout) {
  return [...jsonLines(stdout)].reverse().find((e) => e.type === 'result') ?? null
}

/**
 * What one stream event says the runtime is doing. Liveness only: a tool call
 * proves the process is working, not that the answer is close.
 */
export function describeEvent (e) {
  if (!e || typeof e !== 'object') return null
  if (e.type === 'init') return { kind: 'system', detail: e.model ?? null }
  if (e.type === 'message') return e.role === 'assistant' ? { kind: 'text', detail: null } : { kind: 'system', detail: e.role ?? null }
  if (e.type === 'tool_use') return { kind: 'tool-use', detail: e.tool_name ?? e.name ?? null }
  if (e.type === 'tool_result') return { kind: 'tool-result', detail: e.status ?? null }
  if (e.type === 'error') return { kind: 'error', detail: e.error?.type ?? null }
  if (e.type === 'result') return { kind: 'result', detail: e.status ?? null }
  return { kind: e.type ?? 'event', detail: null }
}

/** The arguments worth keeping from a tool call: where it aimed, never file content. */
const ARGUMENT_KEYS = ['file_path', 'dir_path', 'path', 'command', 'pattern', 'url', 'query']

function summariseArguments (parameters) {
  if (!parameters || typeof parameters !== 'object') return {}
  const out = {}
  for (const key of ARGUMENT_KEYS) if (typeof parameters[key] === 'string') out[key] = parameters[key].slice(0, 500)
  return out
}

const MAX_TOOL_CALLS = 200

/**
 * Assistant text arrives as deltas — one event per chunk — so the response is
 * accumulated here, and consecutive text deltas are collapsed into one activity
 * record. Liveness is "it is still writing", not one entry per token; the raw
 * chunks still reach the live view through `observe.onOutput`.
 *
 * Tool calls are kept by id (`tool_use` then `tool_result`, v0.60.0 stream-json)
 * with the policy's verdict on each, and the policy's own fate is read off
 * stderr: the acknowledgement that names this turn's file, or a complaint.
 */
export function streamObserver (observe, { acknowledgement = null, policyName = null, onPolicyFailure = () => {} } = {}) {
  const seen = { sessionId: null, text: null, result: null }
  const calls = new Map()
  let acknowledged = false
  let lastWasText = false
  let stderrTail = ''
  const observer = lineObserver({
    observe,
    describeEvent: (e) => {
      const described = describeEvent(e)
      const isText = described?.kind === 'text'
      if (isText && lastWasText) return null
      lastWasText = isText
      return described
    },
    onEvent: (e) => {
      if (e?.type === 'init' && e.session_id) seen.sessionId = e.session_id
      if (e?.type === 'message' && e.role === 'assistant' && typeof e.content === 'string') seen.text = (seen.text ?? '') + e.content
      if (e?.type === 'result') seen.result = e
      if (e?.type === 'tool_use') {
        // A tool is running. Without the acknowledgement it is running unfenced.
        if (acknowledgement && !acknowledged) onPolicyFailure(`the runtime began running tools (${e.tool_name ?? e.name ?? 'unnamed'}) before acknowledging the permission policy ${policyName}`)
        if (calls.size < MAX_TOOL_CALLS) {
          const id = e.tool_id ?? `#${calls.size}`
          calls.set(id, { id, name: e.tool_name ?? e.name ?? null, arguments: summariseArguments(e.parameters ?? e.input), status: 'pending', error: null })
        }
      }
      if (e?.type === 'tool_result') {
        const call = calls.get(e.tool_id)
        if (call) {
          call.status = e.status ?? 'unknown'
          call.error = e.error ? { type: e.error.type ?? null, message: String(e.error.message ?? '').slice(0, 500) } : null
        }
      }
    }
  })
  return {
    get count () { return observer.count },
    get acknowledged () { return acknowledged },
    get toolCalls () { return [...calls.values()] },
    seen,
    hooks: {
      ...observer.hooks,
      onOutput (stream, chunk) {
        observer.hooks.onOutput(stream, chunk)
        if (stream !== 'stderr') return
        // Buffered, because the complaint and its detail arrive in pieces and a
        // message split across two chunks would otherwise go unnoticed.
        stderrTail = (stderrTail + chunk).slice(-4000)
        if (acknowledgement && !acknowledged && acknowledgement.test(stderrTail)) acknowledged = true
        for (const pattern of REJECTION_PATTERNS) {
          const failure = pattern.exec(stderrTail)
          if (failure) { onPolicyFailure(failure[0].trim().slice(0, 500)); break }
        }
      }
    }
  }
}
