// Codex adapter: reading the runtime's own session record (rollout) of a session.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { NL } from '../shared.mjs'
import { resolveConnection } from './connection.mjs'

/**
 * What the runtime itself recorded about a session — read off its rollout file,
 * never off the model's answer.
 *
 * The Codex CLI appends one `turn_context` line per turn to
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<stamp>-<session id>.jsonl`, carrying
 * the model and reasoning effort it sent for that turn (observed on codex-cli
 * 0.154.0 and 0.155.1). That is the only CLI-written evidence of an effort
 * having taken effect: the CLI does not validate the value (a nonsense effort
 * is forwarded to the wire as-is), so a recorded effort proves what was SENT,
 * and a completed turn proves the provider accepted it. Both are needed.
 *
 * Read-only, outside the adapter contract; the live checks use it. Returns null
 * when no rollout names the session.
 */
export async function inspectSession ({ session, profile = 'default', endpointRef = null, credentialRef = null, account = null } = {}) {
  const id = session?.id ?? session
  if (!id || typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return null
  const connection = resolveConnection({ profile, endpointRef, credentialRef, account })
  if (connection.error) return null
  const home = connection.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
  const root = path.join(home, 'sessions')
  let file = null
  const walk = async (dir, depth) => {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (file) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory() && depth < 3) await walk(full, depth + 1)
      else if (entry.isFile() && entry.name.endsWith(`-${id}.jsonl`)) file = full
    }
  }
  await walk(root, 0)
  if (!file) return null

  let text
  try { text = await fs.readFile(file, 'utf8') } catch { return null }
  const record = { file, sessionId: id, cliVersion: null, turns: [] }
  for (const line of text.split(NL)) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.type === 'session_meta') record.cliVersion = e.payload?.cli_version ?? record.cliVersion
    if (e.type === 'turn_context') {
      record.turns.push({
        turnId: e.payload?.turn_id ?? null,
        at: e.timestamp ?? null,
        model: e.payload?.model ?? null,
        effort: e.payload?.effort ?? null
      })
    }
  }
  return record
}
