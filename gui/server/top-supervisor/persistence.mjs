// Top-level supervisor part: its view, and what it writes: state.json, the prompts it sent, the chat messages,
// the account of a call and the live output of one.
import { writeAtomic } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { toMicros, toUsd } from '../runtime/ledger.mjs'
import { estimateCallCost } from '../runtime/call-cost.mjs'
import { appendLiveFile } from '../runtime/store.mjs'
import { PROMPT_KEEP_DAYS, PROMPT_PRUNE_EVERY } from './basics.mjs'

export function persistencePart (ts) {
  /*
   * What the RUNNING service loaded, not what is on disk now.
   *
   * "Is the policy active?" was unanswerable from outside the process: the
   * file could be valid while the service that read it was started before the
   * file existed, and nothing reported the difference. Derived rather than
   * stored, so a New session cannot make it stale either.
   */
  const costReading = () => ({ reportedUsd: ts.state.costUsd ?? 0, estimatedUsd: toUsd(ts.state.estimatedCostUsdMicros ?? 0), estimatedCalls: ts.state.estimatedCostCalls ?? 0, unknownCalls: ts.state.unknownCostCalls ?? 0 })

  // The state is small; of the chat a reader gets the newest messages, bounded, and pages the rest (messages(), message()).
  const view = () => {
    const shown = ts.chat.tail()
    return {
    ...structuredClone({ ...ts.state, messages: shown.entries }),
    chat: { total: shown.total, from: shown.from, shown: shown.entries.length, usage: ts.chat.usage(), ...(ts.chat.recovered ? { recovered: ts.chat.recovered } : {}) },
    cost: costReading(),
    asking: ts.asking ? { ...ts.asking } : null,
    spending: {
      active: ts.spending.active,
      reason: ts.spending.reason ?? null,
      decides: ts.spending.active ? (ts.spending.policy.enforceAllowances === true ? 'session limits, then daily and monthly windows' : 'operational guards only; spending is accounting, not admission') : 'session limits only',
      ...(ts.spending.ignored ? { ignored: ts.spending.ignored } : {}),
      policy: ts.spending.policy ?? null,
      ledger: { file: ts.ledger.file, entries: ts.ledger.entryCount, recovered: ts.ledger.recovered, usage: ts.spending.active ? ts.ledger.usage() : null }
    }
  }
  }

  /*
   * Where the supervisor stands, small enough to poll: the app bar reads this
   * every few seconds; view() carries the newest part of the conversation.
   */
  const brief = () => {
    const last = ts.chat.entries.findLast((m) => m.role === 'assistant' && !m.side)
    return {
      status: ts.state.status,
      finishing: Boolean(ts.state.finishing),
      reason: ts.state.reason ?? null,
      model: ts.state.model?.title ?? ts.state.model?.id ?? null,
      pending: ts.state.pending?.kind ?? null,
      calls: ts.state.calls ?? 0,
      starts: ts.state.starts ?? 0,
      limits: { maxCalls: ts.state.limits?.maxCalls ?? null, maxRuns: ts.state.limits?.maxRuns ?? null },
      costUsd: ts.state.costUsd ?? 0,
      cost: costReading(),
      // What this session's model calls cost, as the panel reports cost: tokens
      // and time. Replies recorded before durations were kept add tokens only,
      // and are counted so the time is not mistaken for complete.
      // Kept by the chat as replies come (supervisor-chat.mjs), never recounted per reading.
      usage: ts.chat.briefUsage(),
      ownedRuns: (ts.state.ownedRuns ?? []).length,
      // The last call's prompt size (characters), what the unchanging blocks are measured by.
      lastPromptChars: ts.state.lastPrompt?.chars ?? null,
      last: last ? { text: String(last.text ?? '').slice(0, 280), at: last.at ?? null } : null
    }
  }

  ts.writes = Promise.resolve()

  // The state as it was last written: a save that would write the same bytes writes nothing and tells
  // nobody. The poll saves every few seconds whether or not anything moved, and an idle activation used
  // to rewrite the whole file each time. New chat messages are appended to the chat file first, then the
  // state (which holds no chat) is written.
  let written = null

  async function save () {
    const bytes = JSON.stringify(ts.state, null, 2)
    const owed = ts.chat.pending > 0
    if (bytes === written && !owed) return ts.writes
    const event = { status: ts.state.status, reason: ts.state.reason ?? null, calls: ts.state.calls, starts: ts.state.starts, operation: ts.state.pending?.kind ?? null, invocationId: ts.state.pending?.invocationId ?? null }
    const into = ts.chat
    const write = ts.writes.then(async () => {
      if (owed) await into.flush()
      if (bytes !== written) { await ts.writeState(ts.file, bytes); written = bytes }
      ts.emit(event)
    })
    ts.writes = write.catch(() => {})
    await write
  }

  /*
   * What each call was sent is kept beside the state, never in it (prompts/<invocationId>.json). A prompt
   * carries the whole panel (infrastructure, models, playbooks), so a few hundred of them made state.json
   * tens of megabytes, serialised and rewritten at every save and cloned for every reader of the state.
   * A message names its call (`invocationId`) and the prompt's size (`promptBytes`); `prompt(id)` reads it.
   * Files older than PROMPT_KEEP_DAYS go, looked at once in every PROMPT_PRUNE_EVERY writes.
   */
  const promptFile = (id) => path.join(ts.dir, 'prompts', `${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`)

  let promptWrites = 0

  async function keepPrompt (invocationId, prompt) {
    await fs.mkdir(path.join(ts.dir, 'prompts'), { recursive: true })
    await writeAtomic(promptFile(invocationId), prompt)
    if (promptWrites++ % PROMPT_PRUNE_EVERY) return
    const before = Date.now() - PROMPT_KEEP_DAYS * 86_400_000
    for (const name of await fs.readdir(path.join(ts.dir, 'prompts'))) {
      const entry = path.join(ts.dir, 'prompts', name)
      if ((await fs.stat(entry).catch(() => null))?.mtimeMs < before) await fs.rm(entry, { force: true })
    }
  }

  /*
   * One call's cost into this session's accounting: reported, else estimated from
   * its own tokens, else counted as unknown. What it returns is what its ledger
   * settlement records, and `cost` is what its chat message says.
   */
  function accountCall ({ reported = null, usage = null, model = null, resumed = false, ownUsage = false, fork = false }) {
    const costUsd = typeof reported === 'number' ? reported : typeof usage?.costUsd === 'number' ? usage.costUsd : null
    const estimate = costUsd === null ? estimateCallCost(usage, model?.pricing, { resumed, ownUsage, fork }) : null
    if (costUsd !== null) ts.state.costUsd = (ts.state.costUsd ?? 0) + costUsd
    else if (estimate) {
      ts.state.estimatedCostUsdMicros = (ts.state.estimatedCostUsdMicros ?? 0) + toMicros(estimate.usd)
      ts.state.estimatedCostCalls = (ts.state.estimatedCostCalls ?? 0) + 1
    } else ts.state.unknownCostCalls = (ts.state.unknownCostCalls ?? 0) + 1
    return { costUsd, estimate, cost: { usd: costUsd ?? estimate?.usd ?? null, basis: costUsd !== null ? 'reported' : estimate ? 'estimated' : 'unknown' } }
  }

  function message (role, text, extra = {}) { ts.chat.append({ id: crypto.randomUUID(), at: new Date().toISOString(), role, text, ...extra }) }

  /*
   * What the runtime streams during a call, kept under live/<invocationId>.jsonl
   * and announced as {type:'live'} only after it is written, as for issue runs:
   * the supervisor page shows a working turn's reasoning from it.
   */
  const liveFile = (id) => path.join(ts.dir, 'live', `${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`)

  function liveRecorder (invocationId) {
    let seq = 0, pending = Promise.resolve()
    const sizes = new Map()
    const onOutput = (stream, chunk) => {
      const entry = { seq: ++seq, at: new Date().toISOString(), kind: stream, text: String(chunk) }
      pending = pending.then(() => appendLiveFile(liveFile(invocationId), entry, sizes))
        .then((written) => { if (written.entry) ts.emit({ type: 'live', invocationId, entry: written.entry, prev: written.prev }) })
        .catch(() => {})
    }
    return { observe: { onOutput }, flush: () => pending }
  }

  return { costReading, view, brief, save, promptFile, keepPrompt, accountCall, message, liveFile, liveRecorder }
}
