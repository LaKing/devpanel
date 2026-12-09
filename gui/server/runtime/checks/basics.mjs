// Small helpers of the check runner.
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'

export const NL = String.fromCharCode(10)

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

export async function sha256File (file) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export const sha256Prefixed = (text) => `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`

/*
 * Base versus candidate, command by command (compareBaseline): the lines of
 * each command's full stdout that only one side printed, after replacing the
 * per-check directory names. Generic on purpose — a digest that prints one
 * line per failing test or per file with warnings turns into "new failures"
 * and "changed warning counts" without the engine knowing its format. A line
 * printed twice on one side and once on the other counts once.
 */
export const CHECK_DIR = /devpanel-check-[0-9a-f-]+/g
