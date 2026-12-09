// Project actions: the records of operations under issues/<project>/.actions/ and the checks of their names.
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { ISSUES_DIR as DEFAULT_ISSUES_DIR } from '../issues.js'

export const ISSUES_DIR = () => process.env.DEVPANEL_ISSUES_DIR ?? DEFAULT_ISSUES_DIR

export const OUTPUT_MAX_BYTES = Number(process.env.DEVPANEL_ACTION_OUTPUT_MAX_BYTES ?? 8 * 1024 * 1024)

export const TAIL_CHARS = 16 * 1024

export const ID_RE = /^[a-z0-9-]+$/

const OPERATION_ID_RE = /^[0-9TZ-]+-[0-9a-f]{8}$/

export const fail = (message, status = 400) => Object.assign(new Error(message), { status })

export function actionsDir (issuesDir, project) { return path.join(issuesDir, project, '.actions') }

export function operationDir (issuesDir, project, operationId) { return path.join(actionsDir(issuesDir, project), operationId) }

export async function writeJson (file, value) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  await fs.writeFile(tmp, JSON.stringify(value, null, 2))
  await fs.rename(tmp, file)
}

async function readJson (file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

export function assertProject (project) {
  if (typeof project !== 'string' || !project || project.includes('/') || project.includes('..') || project.startsWith('.')) throw fail('no such project', 404)
}

/** Operation records, newest first. Each is the persisted operation.json (no output). */
export async function listOperations (project, { issuesDir = ISSUES_DIR(), limit = 20 } = {}) {
  assertProject(project)
  let names = []
  try { names = (await fs.readdir(actionsDir(issuesDir, project))).filter((n) => OPERATION_ID_RE.test(n)) } catch { return [] }
  names.sort().reverse()
  const out = []
  for (const name of names.slice(0, limit)) {
    const record = await readJson(path.join(operationDir(issuesDir, project, name), 'operation.json'))
    if (record) out.push(record)
  }
  return out
}

/** One operation with its output after `after` (exclusive), for catch-up and for the model. */
export async function readOperation (project, operationId, { issuesDir = ISSUES_DIR(), after = 0 } = {}) {
  assertProject(project)
  if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) throw fail('no such operation', 404)
  const dir = operationDir(issuesDir, project, operationId)
  const operation = await readJson(path.join(dir, 'operation.json'))
  if (!operation) throw fail('no such operation', 404)
  const entries = []
  let text = ''
  try { text = await fs.readFile(path.join(dir, 'output.jsonl'), 'utf8') } catch { /* nothing written yet */ }
  for (const line of text.split('\n')) {
    if (!line) continue
    try { const entry = JSON.parse(line); if (entry.seq > after) entries.push(entry) } catch { /* torn last line still being written */ }
  }
  return { operation, entries, next: entries.at(-1)?.seq ?? after }
}

/**
 * What a model gets back: the record plus bounded output, so it can judge
 * whether the checkpoint did what it was meant to instead of trusting the exit code.
 */
export function operationReport (operation) {
  const { stdoutTail, stderrTail, ...rest } = operation
  return { ...rest, stdout: stdoutTail ?? '', stderr: stderrTail ?? '', outputBounded: `last ${TAIL_CHARS} characters of each stream` }
}
