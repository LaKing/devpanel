// Notifier: its constants, the payload and link of an alert, and the readers of its files.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TTL_SECONDS } from '../webpush.mjs'

export const ALERT_KINDS = new Set(['question', 'recovery', 'supervisor-question', 'verification-due'])

export const FINAL = new Set(['accepted', 'gone', 'failed', 'unanswered', 'connect-error', 'skipped-revoked'])

const MAX_CONNECT_RETRIES = 3

export const LIST_HORIZON_MS = 2 * TTL_SECONDS * 1000

/** A delivery is over when the push service answered, it was never to be sent, a real timeout ended it, or connecting kept failing. */
export function isTerminal (d) {
  if (d.ending) return true
  if (d.attempts.some((a) => ['accepted', 'gone', 'failed'].includes(a.outcome))) return true
  const last = d.attempts.at(-1)
  if (last?.outcome === 'unanswered' && last.cause !== 'restart') return true
  return last?.outcome === 'connect-error' && (d.connectRetries ?? 0) >= MAX_CONNECT_RETRIES
}

/** What the push service carries: counts and the alert's own page, nothing from an issue and no credential. */
export function alertPayload ({ alertId, createdAt, items }) {
  const kinds = {}
  for (const item of items) kinds[item.kind] = (kinds[item.kind] ?? 0) + 1
  const parts = []
  const questions = (kinds.question ?? 0) + (kinds['supervisor-question'] ?? 0)
  if (questions) parts.push(`${questions} question${questions === 1 ? '' : 's'}`)
  if (kinds.recovery) parts.push(`${kinds.recovery} run${kinds.recovery === 1 ? '' : 's'} to recover`)
  if (kinds['verification-due']) parts.push('full verification due')
  return { v: 1, alertId, createdAt, title: 'devpanel needs attention', body: parts.join(', '), count: items.length, kinds, url: `/alerts/${alertId}`, tag: `devpanel-alert-${alertId}` }
}

/** Where an item's action is: the issue page at the exact run and waiting event, the supervisor's question, or the Full verification page. */
export function itemLink (item) {
  if (item.kind === 'verification-due') return '/verification'
  if (item.kind === 'supervisor-question') return `/supervisor?question=${encodeURIComponent(item.questionId)}`
  const base = `/projects/${encodeURIComponent(item.project)}/${encodeURIComponent(item.issueId)}?run=${encodeURIComponent(item.runId)}`
  if (item.key.startsWith('pause:')) return `${base}&pause=${encodeURIComponent(item.key.split('/').at(-1))}`
  if (item.key.startsWith('recovery:')) return `${base}&recovery=${encodeURIComponent(item.key.split('/').at(-1))}`
  return `${base}&wait=owner-input`
}

/**
 * Lines of an append-only JSONL file. A final line with no newline delimiter, or one that does not parse, is a
 * torn append: it is dropped and the file truncated to its last complete line (unlike the spending ledger, which
 * keeps a valid unterminated entry: here every line can be rewritten from state.json). Damage before the last line
 * is reported and never cut.
 */
export async function readJson (file, absent) {
  let text
  try { text = await fs.readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return absent; throw error }
  return JSON.parse(text)
}

export async function readLines (file, { repair = false } = {}) {
  let text
  try { text = await fs.readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return { lines: [], missing: true }; throw error }
  const parts = text.split('\n')
  const tail = parts.pop()
  const lines = []
  let damaged = null
  let truncated = false
  for (let i = 0; i < parts.length; i++) {
    try { lines.push(JSON.parse(parts[i])) } catch {
      if (i === parts.length - 1 && !tail) { truncated = true; parts.length = i; break }
      damaged = `${path.basename(file)} line ${i + 1} does not parse`
      break
    }
  }
  // Only start() repairs: a reader later on may meet an append still being written, which is not damage.
  if (repair && (tail || truncated) && !damaged) await fs.truncate(file, parts.length ? Buffer.byteLength(parts.join('\n') + '\n') : 0)
  return { lines, damaged, torn: tail || truncated ? `${path.basename(file)} last line does not parse` : null }
}

/** A subscription's keys as Web Push needs them: a P-256 point the browser holds the private key of, and a 16-byte secret. */
export function validKeys (p256dh, auth) {
  const point = Buffer.from(String(p256dh ?? ''), 'base64url')
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(String(auth ?? ''), 'base64url').length !== 16) return false
  try { const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); ecdh.computeSecret(point); return true } catch { return false }
}

// Every project listed, every newer run record read, the supervisor answered, the cycle records read (attention.mjs attentionItems).
export const completeReading = (read) => !read.unreadProjects?.length && !read.unreadRuns?.length && read.questionsRead === true && read.reminderRead !== false

export const deviceOperator = (endpoint) => `device:${crypto.createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 16)}`
