import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

/*
 * What `git add -A` would make of the untracked working tree.
 *
 * The `working-tree` base snapshots the checkout as it is, by running `git add
 * -A` into a throwaway index. Anything that reads the tree to decide whether a
 * run may start is therefore answering one question: what would that command
 * produce, and can it produce anything at all?
 *
 * Two implementations of that answer would drift, and the drift has a direction:
 * a reader that is more permissive than the snapshot approves a tree the launch
 * cannot materialise, and the run dies after admission and preflight have
 * already spent. So the classification lives here once, and both the launch
 * condition and the snapshot use it.
 *
 * The cases that matter, none of which a plain readFile handles:
 *
 *  - A nested repository or worktree. git lists the directory and records a
 *    GITLINK to its HEAD commit. Fingerprinting the word "directory" would miss
 *    every change to what the snapshot actually contains.
 *  - An unreadable regular file. `git add -A` fails on it, so a reading that
 *    shrugs and continues approves a snapshot that cannot be built.
 *  - A special file — fifo, socket, device. readFile on a fifo does not fail, it
 *    BLOCKS, and git cannot record one either way.
 *  - A file that disappears mid-scan. The tree moved while being read, so the
 *    reading describes no single state of it.
 */

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

/*
 * Reading git on the launch path. An output only counted or hashed is streamed:
 * it has no limit. A listing every path of which is then used has to be held, so
 * it has a stated limit (the same for the gate and for provisioning, or the gate
 * refuses a tree the build accepts) and going over it says so.
 */
export const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024
const execFileAsync = promisify(execFile)
const NODE_DEFAULT_LIMIT = 1024 * 1024

export function gitOutputLimit (args, limit) {
  const verb = args.find((a) => !a.startsWith('-') && !/[/=]/.test(a)) ?? ''
  const size = limit >= 1024 * 1024 ? `${limit / (1024 * 1024)} MiB` : `${limit} bytes`
  return Object.assign(new Error(`git ${verb} printed more than the ${size} the panel reads from it, so nothing was decided from a partial output. Ignore, exclude (the project's workspace.excludes) or commit what it lists, then try again.`), { code: 'GIT_OUTPUT_LIMIT', limit })
}

/** execFile's promise, with an output over the limit reported as what it is. */
export async function gitRead (command, args, options = {}) {
  try {
    return await execFileAsync(command, args, options)
  } catch (error) {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error
    throw gitOutputLimit(args, options.maxBuffer ?? NODE_DEFAULT_LIMIT)
  }
}

/** Hand git's stdout to `onChunk` as it arrives; nothing is kept. */
export function streamGit (args, onChunk) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stdout.on('data', onChunk)
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve() : reject(Object.assign(new Error(`git ${args.join(' ')} exited ${code}`), { stderr })))
  })
}

/** The checkout's status as counts, for any number of changed paths. `??` lines are the untracked ones. */
export async function statusCounts (projectPath, { untracked = 'all' } = {}) {
  const NEWLINE = 10
  const QUESTION = 63
  let dirtyPaths = 0
  let untrackedPaths = 0
  let column = 0
  let marks = 0
  await streamGit(['-C', projectPath, 'status', '--porcelain', `--untracked-files=${untracked}`], (chunk) => {
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]
      if (byte === NEWLINE) {
        if (marks === 2) untrackedPaths++
        else if (column) dirtyPaths++
        column = 0
        marks = 0
      } else {
        if (column < 2 && byte === QUESTION) marks++
        column++
      }
    }
  })
  return { dirtyPaths, untrackedPaths }
}

// Git owns ignore and pathspec semantics. Share this selection with snapshot
// admission and destination verification; never discover ignored file contents
// by walking the checkout first.
export const snapshotPathspec = (excludes = []) => ['.', ...excludes.map(p => `:(glob,exclude)${p}`)]

/**
 * The same selection for `git add`, which exits 1 ("The following paths are ignored") when the literal start of an exclude
 * is an ignored path. Leaving such an exclude out is no way around it: `git add -A` still stages a tracked file below an
 * ignored directory, so excluded content could enter the snapshot. An escaped first character leaves no literal start. Git
 * then no longer reads the exclude as a plain name too, which covers what is below it: the other two patterns say that.
 */
export const addPathspec = (excludes = []) => ['.', ...excludes.flatMap((p) => {
  if (/^[*?[\\]/.test(p)) return [p]
  const name = `\\${p.replace(/[*?[\\]/g, '\\$&')}`
  return [...new Set([`\\${p}`, name, p.endsWith('/') ? `${name}**` : `${name}/**`])]
}).map((p) => `:(glob,exclude)${p}`)]

export async function compositionPaths ({ projectPath, run, tracked = false, excludes = [] }) {
  let temporary
  try {
    // The snapshot seeds its private index from HEAD, not the user's index.
    // In particular, a newly force-staged ignored file is absent from that
    // snapshot. Use the identical index basis without adding or hashing files.
    if (tracked) temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-composition-'))
    const options = temporary ? { env: { ...process.env, GIT_INDEX_FILE: path.join(temporary, 'index'), GIT_OPTIONAL_LOCKS: '0' } } : {}
    if (tracked) await run(['-C', projectPath, 'read-tree', 'HEAD'], options)
    return [...new Set((await run(['-C', projectPath, 'ls-files', ...(tracked ? ['--cached'] : []),
      '--others', '--exclude-standard', '-z', '--', ...snapshotPathspec(excludes)], options)).split('\0').filter(Boolean))]
  } finally {
    if (temporary) await fs.rm(temporary, { recursive: true, force: true })
  }
}

const kindOf = (stat) =>
  stat.isSymbolicLink() ? 'symlink'
    : stat.isDirectory() ? 'directory'
      : stat.isFile() ? 'file'
        : stat.isFIFO() ? 'fifo'
          : stat.isSocket() ? 'socket'
            : stat.isBlockDevice() ? 'block-device'
              : stat.isCharacterDevice() ? 'character-device' : 'unknown'

/**
 * Classify every untracked path git reports.
 *
 * @param run  (args, opts) => stdout, a git runner bound to no particular cwd
 * @returns {{entries: Array, blocking: Array, unstable: Array}}
 *          entries    fingerprint material, in git's own order
 *          blocking   paths that would stop `git add -A`; a caller must fail closed
 *          unstable   paths that moved while being read
 */
export async function classifyUntracked ({ projectPath, run, excludes = [] }) {
  const listed = await compositionPaths({ projectPath, run, excludes })
  const entries = []
  const blocking = []
  const unstable = []

  for (const name of listed) {
    const file = path.join(projectPath, name)
    let stat
    try {
      stat = await fs.lstat(file)
    } catch (error) {
      if (error.code === 'ENOENT') unstable.push({ path: name, reason: 'listed by git and gone before it could be read' })
      else blocking.push({ path: name, reason: `cannot be stat'd: ${error.code ?? error.message}`, code: error.code ?? null })
      continue
    }
    const kind = kindOf(stat)

    if (kind === 'symlink') {
      try { entries.push([name, stat.mode, sha(await fs.readlink(file))]) } catch (error) {
        if (error.code === 'ENOENT') unstable.push({ path: name, reason: 'symlink removed mid-scan' })
        else blocking.push({ path: name, reason: `symlink cannot be read: ${error.code ?? error.message}`, code: error.code ?? null })
      }
      continue
    }

    if (kind === 'directory') {
      // A nested repository: what the snapshot records is a gitlink to its HEAD.
      const head = await run(['-C', file, 'rev-parse', 'HEAD']).then((out) => out.trim()).catch(() => null)
      if (head) { entries.push([name, stat.mode, `gitlink:${head}`]); continue }
      const isRepo = await fs.stat(path.join(file, '.git')).then(() => true, () => false)
      if (isRepo) {
        // A nested repository with no commit has no gitlink target; what `git add
        // -A` records is not something to guess at.
        blocking.push({ path: name, reason: 'nested repository has no HEAD commit, so there is no gitlink for the snapshot to record', code: 'EMPTY_NESTED_REPOSITORY' })
        continue
      }
      // Not a repository. git listed the directory itself, which means it is
      // excluding what is inside it — but that is a claim worth checking rather
      // than assuming, because if git would add the contents this entry is not
      // the whole story.
      const inside = (await run(['-C', projectPath, 'ls-files', '--others', '--exclude-standard', '-z', '--', name])).split('\0').filter(Boolean)
      if (inside.length > 1 || (inside.length === 1 && inside[0] !== name)) {
        blocking.push({ path: name, reason: 'git reports this directory and also paths inside it; the snapshot cannot be predicted from the directory alone', code: 'AMBIGUOUS_DIRECTORY' })
      } else entries.push([name, stat.mode, 'directory'])
      continue
    }

    if (kind !== 'file') {
      // Never readFile a fifo: it blocks, and no timeout here would be honest.
      blocking.push({ path: name, reason: `${kind} cannot be recorded by git`, code: 'SPECIAL_FILE' })
      continue
    }

    try {
      entries.push([name, stat.mode, sha(await fs.readFile(file))])
    } catch (error) {
      if (error.code === 'ENOENT') unstable.push({ path: name, reason: 'file removed mid-scan' })
      else blocking.push({ path: name, reason: `cannot be read: ${error.code ?? error.message}`, code: error.code ?? null })
    }
  }
  return { entries, blocking, unstable }
}

/** One sentence naming what would stop the snapshot, and how many more there are. */
export function describeBlocking (blocking) {
  const [first] = blocking
  const more = blocking.length - 1
  return `the working tree cannot be snapshotted: ${first.path} ${first.reason}${more > 0 ? ` (and ${more} other path${more === 1 ? '' : 's'})` : ''}`
}

/*
 * Nested repositories (host settings nestedRepositories: include). A monorepo
 * that keeps its parts as repositories of their own inside its checkout gets
 * them as gitlinks from `git add -A`: a commit id and no content, so a run's
 * worktree held empty directories. Included, each one's place in the snapshot
 * holds what that repository itself would carry — its tracked files as they
 * are on disk and its untracked, unignored ones; never its .git — so the
 * worktree, fingerprint, patch and checks see the whole tree. The project's
 * own repository records the gitlink still, which is why the source base keeps
 * it and a commit delivery that touches a nested path is refused (it cannot be
 * merged into the outer history), while apply-to-source writes the files in
 * place, where the nested repository sees them as its own uncommitted changes.
 */

const NUL = String.fromCharCode(0)

/** The gitlinks of an index whose directories in the checkout are repositories. */
export async function nestedRepositories ({ projectPath, git }) {
  const out = []
  for (const line of (await git(['ls-files', '--stage', '-z'])).split(NUL)) {
    const m = /^160000 [0-9a-f]+ \d\t(.+)$/.exec(line)
    if (!m) continue
    const dir = path.join(projectPath, m[1])
    if (await fs.lstat(path.join(dir, '.git')).then(() => true, () => false)) out.push(m[1])
  }
  return out.sort()
}

/**
 * What a nested repository would carry, as paths relative to the outer
 * checkout: [{ rel, full, link, exec }]. A repository nested in it in turn is
 * read the same way. Paths matching `excludes` (globs, as the snapshot's) are left out.
 */
export async function nestedFiles ({ projectPath, root, excludes = [], run, onRepository = null }) {
  const out = []
  const listed = (await run(['-C', path.join(projectPath, root), 'ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split(NUL).filter(Boolean)
  for (const name of [...new Set(listed)].sort()) {
    const rel = `${root}/${name.replace(/\/$/, '')}`
    if (excludes.some((pattern) => path.matchesGlob(rel, pattern))) continue
    const full = path.join(projectPath, rel)
    const stat = await fs.lstat(full).catch(() => null)
    if (!stat) continue   // tracked there, deleted on disk: absent, as the outer snapshot treats its own
    if (stat.isDirectory()) {
      if (await fs.lstat(path.join(full, '.git')).then(() => true, () => false)) {
        await onRepository?.(rel)
        out.push(...await nestedFiles({ projectPath, root: rel, excludes, run, onRepository }))
      }
      continue
    }
    if (stat.isSymbolicLink()) out.push({ rel, full, link: true, exec: false })
    else if (stat.isFile()) out.push({ rel, full, link: false, exec: (stat.mode & 0o100) !== 0 })
    else out.push({ rel, full, special: true })
  }
  return out
}

/*
 * What a nested repository holds that the snapshot cannot record, in
 * classifyUntracked's shape: a name with a newline, which hash-object
 * --stdin-paths cannot take, and a listed path that is no longer a file, link or
 * directory when read (git lists no special files; never read one: a fifo
 * blocks). Refused rather than left out, as the outer tree's are.
 */
const nestedBlocking = (files) => files.flatMap((f) => f.special
  ? [{ path: f.rel, reason: 'is a special file and cannot be recorded by git', code: 'SPECIAL_FILE' }]
  : f.rel.includes('\n') ? [{ path: f.rel, reason: 'has a newline in its name, which the snapshot cannot record', code: 'NEWLINE_NAME' }] : [])

/**
 * Replace each nested repository's gitlink in the index `env` names with its
 * files, as blobs written where `env` sends objects. `runProcess`-shaped
 * `exec` (stdin), `git` bound to the outer checkout and `env`.
 */
export async function includeNested ({ projectPath, nested, excludes, git, exec, env, onRepository = null }) {
  const record = []
  // runProcess keeps the TAIL of an output over its limit, which would read here
  // as a repository with fewer files.
  const plain = (args) => exec({ command: 'git', args, env: process.env, maxBuffer: GIT_OUTPUT_LIMIT }).then((r) => {
    if (r.code !== 0) throw new Error(r.stderr.trim())
    if (r.truncated) throw gitOutputLimit(args, GIT_OUTPUT_LIMIT)
    return r.stdout
  })
  for (const root of nested) {
    const head = (await plain(['-C', path.join(projectPath, root), 'rev-parse', '-q', '--verify', 'HEAD']).catch(() => '')).trim() || null
    await onRepository?.(root)
    const files = await nestedFiles({ projectPath, root, excludes, run: plain, onRepository })
    const blocking = nestedBlocking(files)
    if (blocking.length) throw Object.assign(new Error(`${describeBlocking(blocking)}. It is inside nested repository ${root}, which nestedRepositories: include snapshots as it is.`), { code: 'UNREADABLE_WORKTREE', blocking })
    await git(['update-index', '--force-remove', '--', root], { env })
    const regular = files.filter((f) => !f.link)
    const hashed = regular.length
      ? (await exec({ command: 'git', args: ['-C', projectPath, 'hash-object', '-w', '--no-filters', '--stdin-paths'], env, stdin: regular.map((f) => f.full).join('\n') + '\n' })).stdout.trim().split('\n')
      : []
    if (hashed.length !== regular.length) throw new Error(`could not hash the files of nested repository ${root}`)
    const entries = regular.map((f, i) => `${f.exec ? '100755' : '100644'} ${hashed[i]}\t${f.rel}`)
    for (const f of files.filter((f) => f.link)) {
      const sha = (await exec({ command: 'git', args: ['-C', projectPath, 'hash-object', '-w', '--stdin'], env, stdin: await fs.readlink(f.full) })).stdout.trim()
      entries.push(`120000 ${sha}\t${f.rel}`)
    }
    if (entries.length) {
      const added = await exec({ command: 'git', args: ['-C', projectPath, 'update-index', '--add', '-z', '--index-info'], env, stdin: entries.join(NUL) + NUL })
      if (added.code !== 0) throw new Error(`could not record nested repository ${root}: ${added.stderr.trim()}`)
    }
    record.push({ path: root, head, files: entries.length })
  }
  return record
}
