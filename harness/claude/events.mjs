// Claude adapter: reading the runtime's event stream: the final result, the runtime's own errors and the activity
// reported to the engine.
import { NL, lineObserver } from '../shared.mjs'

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

/** The last `result` record, or the whole output when it is one JSON document. */
/** The runtime's own error reports in a stream-json transcript, as text. */
export function runtimeErrors (stdout) {
  const found = []
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.includes('error')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.is_api_error_message || event?.type === 'error' || (event?.type === 'result' && event.is_error)) {
      const text = event.message?.content?.map?.((c) => c?.text).filter(Boolean).join(' ') ?? event.result ?? event.message ?? ''
      found.push([event.error, event.subtype, event.api_error_status, typeof text === 'string' ? text : JSON.stringify(text)].filter(Boolean).join(': '))
    }
  }
  return found.slice(-5).join('\n').slice(-2000)
}

/** A result record without the model's answer, unless the runtime marked it an error. */
export function runtimeResult (result) {
  const { result: text, ...rest } = result ?? {}
  return result?.is_error ? { ...rest, result: typeof text === 'string' ? text.slice(0, 1000) : text } : rest
}

export function finalResult (stdout) {
  const lines = jsonLines(stdout)
  const result = [...lines].reverse().find((e) => e.type === 'result')
  if (result) return result
  try {
    const whole = JSON.parse(stdout)
    return whole && typeof whole === 'object' && 'result' in whole ? whole : null
  } catch { return null }
}

/**
 * What one stream event says the runtime is doing. Liveness only: a tool call
 * proves the process is working, not that the answer is close.
 */
export function describeEvent (e) {
  if (!e || typeof e !== 'object') return null
  if (e.type === 'system') return { kind: 'system', detail: e.subtype ?? null }
  if (e.type === 'assistant') {
    const content = e.message?.content ?? []
    const tool = content.find((c) => c.type === 'tool_use')
    if (tool) return { kind: 'tool-use', detail: tool.name ?? null }
    if (content.some((c) => c.type === 'text')) return { kind: 'text', detail: null }
    return { kind: 'assistant', detail: null }
  }
  if (e.type === 'user') return { kind: 'tool-result', detail: null }
  if (e.type === 'result') return { kind: 'result', detail: e.subtype ?? null }
  return { kind: e.type ?? 'event', detail: null }
}

/** The shared observer, remembering the last `result` record seen on the stream and the CLI version from `init`. */
export function streamObserver (observe, onSandboxFailure = () => {}) {
  let result = null
  let cliVersion = null
  const bashCalls = new Map()
  const observer = lineObserver({ observe, describeEvent, onEvent: e => {
    if (e?.type === 'result') result = e
    if (e?.type === 'system' && e.subtype === 'init' && typeof e.claude_code_version === 'string') cliVersion = e.claude_code_version
    for (const block of e?.message?.content ?? []) {
      if (e.type === 'assistant' && block.type === 'tool_use' && block.name === 'Bash') bashCalls.set(block.id, String(block.input?.command ?? ''))
      if (e.type !== 'user' || block.type !== 'tool_result' || !bashCalls.has(block.tool_use_id)) continue
      const command = bashCalls.get(block.tool_use_id)
      bashCalls.delete(block.tool_use_id)
      // A command that names bwrap speaks for itself: a seat probing namespaces got this
      // answer from its own call, and it says nothing about the sandbox around the call.
      // The sandbox's own failure still shows on the turn's next command.
      if (/\bbwrap\b/.test(command)) continue
      const text = typeof block.content === 'string' ? block.content : (block.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')
      const failure = /^(?:Exit code [1-9]\d*\s*)?(bwrap:[^\n]*)/i.exec(text.trim())
      if (failure && block.is_error !== false) onSandboxFailure(failure[1].slice(0, 2000))
    }
  } })
  return {
    get count () { return observer.count },
    /** The last `result` record seen on the stream, whatever the buffer retained. */
    get result () { return result },
    /** `claude_code_version` from the init record, when the stream carried one. */
    get cliVersion () { return cliVersion },
    hooks: observer.hooks
  }
}
