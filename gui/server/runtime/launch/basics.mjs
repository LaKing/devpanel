// Small helpers of the launch path: the git call, its output limit, and whether a path is inside a checkout.
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertLaunchable } from '../../config/preflight.mjs'
import { GIT_OUTPUT_LIMIT, gitRead } from '../working-tree.mjs'

export const run = gitRead

export const BIG = { maxBuffer: GIT_OUTPUT_LIMIT }

/** The run's start, in epoch seconds, read from its id (`2026-09-26T15-02-24-449Z-…`); a fixed date when the id has none. */
export function runEpoch (runDir) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(path.basename(runDir))
  if (!m) return 1000000000
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000)
}

/**
 * The exclusions whose literal directory prefix stays inside the checkout, i.e.
 * does not pass through a symlink (the link itself may be named). The others
 * apply inside materialized links (selection v1) and would make git refuse the
 * whole pathspec.
 */
export async function withinCheckout (projectPath, patterns) {
  const out = []
  for (const pattern of patterns) {
    const parts = pattern.split('/')
    const literal = []
    for (const part of parts.slice(0, -1)) { if (/[*?[]/.test(part)) break; literal.push(part) }
    let through = false
    for (let i = 1; i <= literal.length && !through; i++) {
      through = await fs.lstat(path.join(projectPath, ...literal.slice(0, i))).then((st) => st.isSymbolicLink(), () => false)
    }
    if (!through) out.push(pattern)
  }
  return out
}

/** The refusal assertLaunchable would raise, as a value. */
export function tryAssert (result) {
  try {
    assertLaunchable(result)
    return new Error('refusing to launch: preflight did not pass')
  } catch (error) {
    return error
  }
}
