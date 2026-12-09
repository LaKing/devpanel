// Codex adapter: reading the runtime's event stream: the session id, usage and text, the runtime's own errors, the
// settings it ignored, and the activity reported to the engine.
import { NL, lineObserver } from '../shared.mjs'

/** codex exec --json emits a JSONL event stream; the pieces we need are scattered. */
export function parseEvents (stdout) {
  const events = []
  for (const line of stdout.split(NL)) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* non-JSON progress lines */ }
  }

  let sessionId = null
  let text = null
  let usage = null

  for (const e of events) {
    sessionId = e.session_id ?? e.conversation_id ?? e.thread_id ?? sessionId
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text ?? text
    if (e.usage) usage = e.usage
  }

  return { events, sessionId, text, usage }
}

/** `error` and `turn.failed` events from `exec --json`, as text. */
export function codexErrors (stdout) {
  const found = []
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.includes('"type"')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type === 'error') found.push(String(event.message ?? JSON.stringify(event)))
    else if (event?.type === 'turn.failed') found.push(String(event.error?.message ?? JSON.stringify(event.error ?? event)))
  }
  return found.slice(-5).join('\n').slice(-2000)
}

/*
 * Settings the runtime said it ignored: `Codex is ignoring N unrecognized configuration setting(s) ... session-flags:
 * `key` is ignored.` arrives as an error item on the event stream of a turn that otherwise succeeds.
 * Decision: a setting that carries the fence (the sandbox mode, its writable roots, the approval policy) is not
 * allowed to vanish silently with a runtime upgrade: a turn that ran without it fails as an environment fault, in the
 * runtime's own words, and nothing of its answer is used. Any other ignored key is reported on the turn's diagnostics.
 */
export const FENCE_SETTING = /^(sandbox_mode|approval_policy|sandbox_workspace_write(\.|$))/

export function ignoredSettings (stdout) {
  const keys = new Set()
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.includes('unrecognized configuration setting')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const message = String(event?.item?.message ?? event?.message ?? '')
    if (!/ignoring \d+ unrecognized configuration setting/i.test(message)) continue
    for (const match of message.matchAll(/`([^`]+)` is ignored/g)) keys.add(match[1])
  }
  return [...keys]
}

// --- the event stream ---------------------------------------------------------

/** What one `codex exec --json` event says the runtime is doing. Liveness only. */
export function describeEvent (e) {
  if (!e || typeof e !== 'object' || !e.type) return null
  const item = e.item?.type ?? null
  if (e.type === 'item.started' || e.type === 'item.completed') {
    return { kind: item === 'command_execution' ? 'tool-use' : item === 'agent_message' ? 'text' : (item ?? 'item'), detail: e.item?.command ?? null }
  }
  if (e.type.startsWith('turn.')) return { kind: e.type, detail: null }
  if (e.type.startsWith('session.') || e.type.startsWith('thread.')) return { kind: 'system', detail: e.type }
  return { kind: e.type, detail: null }
}

/** The shared observer, capturing session id, usage and the last agent message. */
export function streamObserver (observe) {
  const seen = { sessionId: null, usage: null, text: null }
  const observer = lineObserver({
    observe,
    describeEvent,
    onEvent: (e) => {
      seen.sessionId = e.session_id ?? e.conversation_id ?? e.thread_id ?? seen.sessionId
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') seen.text = e.item.text ?? seen.text
      if (e.usage) seen.usage = e.usage
    }
  })
  return { get count () { return observer.count }, seen, hooks: observer.hooks }
}
