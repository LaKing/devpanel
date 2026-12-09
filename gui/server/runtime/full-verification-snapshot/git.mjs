// Full verification snapshot: bounded Git readings and path helpers.
import fs from 'node:fs/promises'
import path from 'node:path'
import { engineGitEnv } from '../engine-git.mjs'
import { GIT_OUTPUT_LIMIT, gitRead } from '../working-tree.mjs'

/** Paths shown in a record, an issue or an event; every list also carries its total. */
export const SHOWN_PATHS = 20

export const NUL = String.fromCharCode(0)

/** One read-only git call; stdout. */
export async function readGit (args) {
  const { stdout } = await gitRead('git', args, { maxBuffer: GIT_OUTPUT_LIMIT, env: engineGitEnv({ GIT_OPTIONAL_LOCKS: '0' }) })
  return stdout
}

export const bounded = (items) => ({ paths: items.slice(0, SHOWN_PATHS), total: items.length })

export const inside = (rel, prefix) => !prefix || rel === prefix || rel.startsWith(`${prefix}/`)

export const below = (rel, prefix) => (!prefix ? rel : rel === prefix ? '' : rel.slice(prefix.length + 1))

export const matches = (rel, patterns) => patterns.some((p) => path.matchesGlob(rel, p) || path.matchesGlob(rel, `${p}/**`))

export async function commonDir (checkout, git) {
  return fs.realpath((await git(['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())
}
