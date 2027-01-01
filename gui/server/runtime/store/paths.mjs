// Where a run's files are: the runs directory of an issue and one run's directory, with the run id checked.
import { parseFault, readRegularFile } from '../persistence.mjs'
import path from 'node:path'

export const NL = String.fromCharCode(10)

export const runsDir = (issuePath) => path.join(issuePath, 'runs')

/*
 * A run id is a single path segment of letters, digits, '-' and '_'. Checked
 * here, where every run path is built, because the id arrives from URLs:
 * Express decodes %2F, and path.join would follow '..' out of the runs folder.
 */
const RUN_ID = /^[A-Za-z0-9_-]+$/

export const runDir = (issuePath, runId) => {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw Object.assign(new Error('Invalid run id'), { status: 400 })
  return path.join(runsDir(issuePath), runId)
}

// Every record the store reads (run.json, the snapshot, outputs, baselines) through a non-blocking regular-file read.
// One that does not parse is named: "Unexpected end of JSON input" alone says neither which file nor whose.
export const readJson = async (file) => {
  const text = await readRegularFile(file, 'utf8')
  try { return JSON.parse(text) } catch (cause) { throw new SyntaxError(`${file} cannot be read: ${parseFault(text)}`, { cause }) }
}
