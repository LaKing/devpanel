#!/usr/bin/env node
// Compare Claude tool use across saved runs without opening a session or replaying a command.
// Usage: node gui/tools/claude-denials.mjs <run-directory> [<run-directory> ...]
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

async function * records (file) {
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    try { yield JSON.parse(line) } catch { throw new Error('Invalid JSON in ' + path.basename(file)) }
  }
}

function category (message = '') {
  if (/[/\\]related[/\\].*was blocked/i.test(message)) return 'relatedRoot'
  if (/variable in this command/i.test(message)) return 'variable'
  if (/quoted text in this command/i.test(message)) return 'quotedText'
  if (/contains brace with quote/i.test(message)) return 'bracesAndQuotes'
  if (/multiple operations/i.test(message)) return 'multipleOperations'
  if (/^find /i.test(message)) return 'find'
  if (/^sed /i.test(message)) return 'sed'
  return 'other'
}

// Live records are chunks, not CLI lines. A denial may straddle several chunks,
// or share one with both a tool result and the final permission_denials list.
async function readTurn (file, totals) {
  const calls = new Map()
  const denied = new Map()
  const errors = new Set()
  let result = false
  let pending = ''
  function accept (line) {
    if (!line.trim()) return
    let event
    try { event = JSON.parse(line) } catch { totals.unparsedOutputLines++; return }
    const content = event?.message?.content
    if (Array.isArray(content)) {
      for (const c of content) {
        if (event.type === 'assistant' && c?.type === 'tool_use' && c.id) calls.set(c.id, c.name)
        if (event.type === 'user' && c?.type === 'tool_result' && c.is_error && c.tool_use_id) errors.add(c.tool_use_id)
      }
    }
    if (event?.type === 'system' && event.subtype === 'permission_denied' && event.tool_use_id) {
      denied.set(event.tool_use_id, { name: event.tool_name, reason: category(event.message) })
    }
    if (event?.type === 'result') {
      result = true
      for (const d of Array.isArray(event.permission_denials) ? event.permission_denials : []) {
        if (d?.tool_use_id && !denied.has(d.tool_use_id)) denied.set(d.tool_use_id, { name: d.tool_name, reason: 'summaryOnly' })
      }
    }
  }
  for await (const row of records(file)) {
    if (row?.kind !== 'stdout' || typeof row.text !== 'string') continue
    const lines = (pending + row.text).split('\n')
    pending = lines.pop()
    for (const line of lines) accept(line)
  }
  accept(pending)
  totals.turns++
  if (!result) {
    totals.turnsWithoutResult++
    totals.denialsWithoutResult += denied.size
  }
  totals.toolCalls += calls.size
  totals.bashCalls += [...calls.values()].filter(name => name === 'Bash').length
  totals.permissionDenials += denied.size
  for (const [id, info] of denied) {
    if (!calls.has(id)) totals.denialsWithoutCall++
    if ((info.name || calls.get(id)) === 'Bash') {
      totals.bashDenials++
      totals.bashReasons[info.reason] = (totals.bashReasons[info.reason] ?? 0) + 1
    }
  }
  for (const id of errors) if (!denied.has(id)) totals.otherToolErrors++
}

export async function claudeDenials (dir) {
  const turns = new Set()
  for await (const entry of records(path.join(dir, 'adapters', 'claude-ledger.jsonl'))) {
    if (typeof entry?.invocationId !== 'string' || !/^[\w-]+$/.test(entry.invocationId)) throw Error('Invalid Claude invocation id')
    turns.add(entry.invocationId)
  }
  const totals = {
    run: path.basename(path.resolve(dir)), turns: 0, missingLogs: 0, unparsedOutputLines: 0, turnsWithoutResult: 0,
    toolCalls: 0, permissionDenials: 0, bashCalls: 0, bashDenials: 0, otherToolErrors: 0,
    denialsWithoutResult: 0, denialsWithoutCall: 0, bashReasons: {}
  }
  for (const id of turns) {
    try { await readTurn(path.join(dir, 'live', id + '.jsonl'), totals) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      totals.missingLogs++
    }
  }
  const complete = !totals.missingLogs && !totals.denialsWithoutCall && !totals.unparsedOutputLines
  const pct = (n, d) => complete && d ? Math.round(n * 10000 / d) / 100 : null
  return { ...totals, percentAllToolsDenied: pct(totals.permissionDenials, totals.toolCalls), percentBashDenied: pct(totals.bashDenials, totals.bashCalls) }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  if (!args.length || args.includes('--help')) {
    console.log('Usage: node gui/tools/claude-denials.mjs <run-directory> [<run-directory> ...]')
    if (!args.length) process.exitCode = 2
  } else {
    for (const dir of args) {
      try { console.log(JSON.stringify(await claudeDenials(dir))) } catch (e) {
        console.error(path.basename(dir) + ': ' + (e.code || e.message))
        process.exitCode = 1
      }
    }
  }
}
