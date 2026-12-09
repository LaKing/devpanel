// Ref retention: strict Git calls and the names of refs/devpanel/*.
import fs from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { engineGitEnv, HARDENED } from '../engine-git.mjs'

export const RUN_ID = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-[0-9a-f]{8}'

const PER_RUN = new RegExp(`^refs/devpanel/(base|candidates|reviewed)/(${RUN_ID})$`)

const PER_ATTEMPT = new RegExp(`^refs/devpanel/(reconciled|delivery-return)/(${RUN_ID})-(\\d+)(-source)?$`)

export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export const NUL = String.fromCharCode(0)

export class RefRetirementAborted extends Error {
  constructor (message, { kind = 'enumeration', command = null, stderr = null, at = null } = {}) {
    super(message)
    this.name = 'RefRetirementAborted'
    this.kind = kind
    this.command = command
    this.stderr = stderr
    this.at = at
  }

  toJSON () { return { aborted: true, kind: this.kind, message: this.message, command: this.command, stderr: this.stderr, at: this.at } }
}

export const gitArgs = (args) => ['--no-replace-objects', ...HARDENED, ...args]

// No lazy fetch from a promisor remote: a read here must never write objects (a partial clone answers a missing object with an error instead).
export const retirementEnv = () => engineGitEnv({ GIT_NO_LAZY_FETCH: '1' })

/**
 * Git as the retirement path runs it: no replacement objects, hardened, and
 * strict. A non-zero exit is `git-failed`; anything on stderr beside exit 0 is
 * `git-warning`. Only a clean call returns its stdout. Never pass -q/--quiet:
 * it silences exactly the warnings this exists to see.
 */
export function strictGit (args, { input = null } = {}) {
  const full = gitArgs(args)
  const command = `git ${args.join(' ')}`
  return new Promise((resolve, reject) => {
    const child = execFile('git', full, { env: retirementEnv(), maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(new RefRetirementAborted(`${command}: ${error.message}`, { kind: 'git-failed', command, stderr: String(stderr ?? '') }))
      if (error) return reject(new RefRetirementAborted(`${command} exited ${error.code}: ${String(stderr).trim().split('\n')[0]}`, { kind: 'git-failed', command, stderr: String(stderr) }))
      if (String(stderr).length) return reject(new RefRetirementAborted(`${command} warned: ${String(stderr).trim().split('\n')[0]}`, { kind: 'git-warning', command, stderr: String(stderr) }))
      resolve(String(stdout))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

/** `{ family, runId }` of a ref this rule knows, else null (kept as another shape). */
export function parseRef (name) {
  const m = PER_RUN.exec(name) ?? PER_ATTEMPT.exec(name)
  return m ? { family: m[1], runId: m[2] } : null
}

/** Every refs/devpanel/* ref of a repository: `[{ ref, oid, symref }]`. Strict: a malformed line aborts. */
export async function listRefs (repository, names = ['refs/devpanel/']) {
  const out = await strictGit(['--git-dir', repository, 'for-each-ref', '--format=%(objectname) %(refname) %(symref)', ...names])
  const refs = []
  for (const line of out.split('\n')) {
    if (!line) continue
    const [oid, ref, symref = '', ...rest] = line.split(' ')
    if (!OID.test(oid) || !ref?.startsWith('refs/devpanel/') || rest.length) throw new RefRetirementAborted(`unreadable for-each-ref line: ${line}`, { kind: 'enumeration', at: { repository } })
    refs.push({ ref, oid, symref })
  }
  return refs
}

export const refFormat = async (repository) => (await strictGit(['--git-dir', repository, 'rev-parse', '--show-ref-format'])).trim()

/** The destination checkout as the commit proof binds it: its real path, Git common directory and HEAD commit. */
export async function retirementTarget (dir) {
  const real = await fs.realpath(dir)
  const common = (await strictGit(['-C', real, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
  return { path: real, repository: await fs.realpath(common), head: (await strictGit(['-C', real, 'rev-parse', '--verify', 'HEAD^{commit}'])).trim() }
}
