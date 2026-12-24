// Stored selftest results: the live files, which content each describes, and the marks of content that failed.
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { systemClock } from '../clock.mjs'
import { RESULT_FILE, FINGERPRINT_RULE } from '../fingerprint.mjs'
import { hashFiles } from '../hash-files.mjs'
import { currentOwner, ownerLiveness } from '../lock.mjs'
import { hostPlatform } from '../platform.mjs'
import { locksRoot, poolDirectory } from '../module-locks.mjs'
import { collectionMatcher, moduleChecksums } from '../modules-tier.mjs'
import { readRegularFile, writeJson } from '../persistence.mjs'
import { acquireSourceLocks, releaseSourceLocks } from '../source-lock.mjs'
import { identityOf, recordProblem, moduleOfRecord } from './format.mjs'
import { digest } from './dependencies.mjs'

/*
 * One file per module, <pool>/content/<hash>.json beside the module locks. It is no store of results: it never
 * holds a pass, only
 *   written   which content the record devpanel delivered last describes (the framework's identity beside the
 *             panel's checksum of the same bytes)
 *   voided    contents whose check failed or was cut short: no record of them is used until a newer pass is delivered
 *   testing   contents under test now, with their owner, so a panel that dies in a test leaves its word
 */
const exec = promisify(execFile)
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)
const stateFile = (pool, dir) => path.join(poolDirectory(pool), 'content', `${sha(dir)}.json`)
const EMPTY = () => ({ written: null, voided: [], testing: [] })

/** Where a module lives in the live source: its collection's real directory, so a linked framework module is one place for every project. */
export async function liveModuleDir (projectPath, module) {
  const [collection, name] = module.split('/')
  const base = await fs.realpath(path.join(projectPath, collection)).catch(async () => path.join(await fs.realpath(projectPath).catch(() => projectPath), collection))
  return path.join(base, name)
}

/** What git says of a module's result file in the live source: `tracked`, `untracked`, or `unknown` when it cannot say. */
const resultFileIn = (dir) => exec('git', ['-C', dir, 'ls-files', '--error-unmatch', '--', RESULT_FILE]).then(() => 'tracked', (error) => error.code === 1 ? 'untracked' : 'unknown')

/** Why a live project's own result files rule stored results out, or null: git tracks one of them, or cannot say. */
export async function trackedResults (projectPath, collections) {
  const isCollection = collectionMatcher(collections)
  for (const collection of (await fs.readdir(projectPath).catch(() => [])).filter(isCollection).sort()) {
    const dir = await fs.realpath(path.join(projectPath, collection)).catch(() => null)
    const modules = dir ? await fs.readdir(dir, { withFileTypes: true }).catch(() => null) : null
    if (!modules) continue
    let tracked
    try {
      tracked = (await exec('git', ['-C', dir, 'ls-files', '-z', '--', `:(glob)*/${RESULT_FILE}`], { maxBuffer: 16 * 1024 * 1024 })).stdout.split('\0').filter(Boolean)[0] ?? null
    } catch (error) { return `git could not say whether ${collection} tracks ${RESULT_FILE} (${String(error.stderr || error.message).trim().slice(0, 200)})` }
    // A module with a repository of its own is not in its collection's index.
    for (const m of tracked ? [] : modules.filter((e) => e.isDirectory())) {
      const own = path.join(dir, m.name)
      if (await fs.lstat(path.join(own, '.git')).then(() => true, () => false) && await resultFileIn(own) !== 'untracked') { tracked = `${m.name}/${RESULT_FILE}`; break }
    }
    if (tracked) return `the project tracks ${collection}/${tracked} as its own source`
  }
  return null
}

/** Why a module's live directory is not read or written through, or null: a link there could lead anywhere. */
const linkedModule = (dir) => fs.lstat(dir).then((s) => s.isSymbolicLink() ? 'the module directory is a link' : null, () => null)

/** The live record of a module: `{ state: none | record | unusable, record?, identity?, reason? }`. */
export async function liveRecord (dir, module) {
  const linked = await linkedModule(dir)
  if (linked) return { state: 'unusable', reason: linked }
  let text
  try { text = await readRegularFile(path.join(dir, RESULT_FILE), 'utf8') } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? { state: 'none' } : { state: 'unusable', reason: `it cannot be read (${error.message})` }
  }
  let record
  try { record = JSON.parse(text) } catch (error) { return { state: 'unusable', reason: `it is no JSON (${error.message})` } }
  const problem = recordProblem(record) ?? (moduleOfRecord(record) === module ? null : `it is of ${moduleOfRecord(record)}`)
  return problem ? { state: 'unusable', reason: problem } : { state: 'record', record, identity: identityOf(record) }
}

const chains = new Map()
/** One change of a module's state file at a time: `change(state)` edits it, and its answer is returned. */
function update (pool, { module, dir }, change) {
  const file = stateFile(pool, dir)
  const next = (chains.get(file) ?? Promise.resolve()).then(async () => {
    const read = await readRegularFile(file, 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error })
    const state = { ...EMPTY(), ...read, module, dir }
    const before = JSON.stringify(state)
    const answer = await change(state)
    if (JSON.stringify(state) !== before) await writeJson(file, state)
    return answer
  })
  const settled = next.catch(() => {}).then(() => { if (chains.get(file) === settled) chains.delete(file) })
  chains.set(file, settled)
  return next
}

const matches = (entry, { checksum, identity }) => entry.checksum === checksum || Boolean(identity && entry.identity === identity)

/** What the panel knows a content's identity to be: given by the framework's reading, else learned when it delivered the same bytes. */
const identityKnown = (state, { checksum, identity = null }) => identity ?? (state.written?.checksum === checksum ? state.written.identity : null)

/**
 * Void one content in an open state. The live file goes only when `remove` and its own identity is the content's:
 * `{ module, reason, file: removed | other-content | none | unproven | unusable | kept | source }`.
 */
async function voidIn (state, { checksum, identity, reason, runId, remove }, clock) {
  const known = identityKnown(state, { checksum, identity })
  state.voided = [...state.voided.filter((v) => v.checksum !== checksum), { checksum, identity: known, reason, runId, at: clock.iso() }]
  const said = { module: state.module, reason }
  const live = await liveRecord(state.dir, state.module)
  if (live.state === 'none') return { ...said, file: 'none' }
  const file = path.join(state.dir, RESULT_FILE)
  if (live.state === 'unusable') return { ...said, file: 'unusable', path: file }
  if (!known) return { ...said, file: 'unproven', path: file }
  if (live.identity !== known) return { ...said, file: 'other-content' }
  if (!remove) return { ...said, file: 'kept', path: file }
  if (await resultFileIn(state.dir) !== 'untracked') return { ...said, file: 'source', path: file }
  await fs.rm(file, { force: true })
  return { ...said, file: 'removed' }
}

/** A dead owner's test was cut short: its contents are voided, as an interruption's. */
async function settleDead (state, { platform, clock }) {
  const out = []
  for (const t of [...state.testing]) {
    if (await ownerLiveness(t.owner, { platform }) !== 'dead') continue
    state.testing = state.testing.filter((x) => x.id !== t.id)
    out.push(await voidIn(state, { ...t, reason: 'interrupted', remove: t.remove !== false }, clock))
  }
  return out
}

/**
 * Whether a record may be given to a drive that tests `content` ({ module, dir, checksum }): `{ record }`, or `{ withheld: reason }`, or neither.
 * `handed` ({ record, testedAt }) is what the drive it waited for passed with: it stands before the live file, unless a check failed since that test.
 */
export async function usableRecord (pool, content, { platform = hostPlatform(), clock = systemClock, handed = null } = {}) {
  return update(pool, content, async (state) => {
    await settleDead(state, { platform, clock })
    const incompatible = record => {
      const problem = recordProblem(record)
      if (problem) return { withheld: problem }
      if (moduleOfRecord(record) !== content.module) return { withheld: 'the record names another module' }
      if (content.identity && identityOf(record) !== content.identity) return { withheld: 'the current test inputs differ (module, core or dependencies)', known: record }
      if (content.closure !== undefined) {
        if (!content.closure) return { withheld: 'the reader did not bind every reachable dependency to this tree', known: record }
        const evidence = handed ?? state.written
        if (evidence?.closure !== content.closure || (!handed && evidence?.recordDigest !== digest(record))) {
          return { withheld: 'the complete dependency graph or its recorded test inputs differ or are unknown', known: record }
        }
      }
      return null
    }
    if (handed) {
      const conflict = incompatible(handed.record)
      if (conflict) return conflict
      const since = state.voided.find((v) => matches(v, { checksum: content.checksum, identity: identityOf(handed.record) }) && v.at >= handed.testedAt)
      return since ? { withheld: `a check of this content ${since.reason === 'interrupted' ? 'was interrupted' : 'failed'} at ${since.at}`, known: handed.record } : { record: handed.record }
    }
    const live = await liveRecord(content.dir, content.module)
    if (live.state === 'none') return {}
    if (live.state === 'unusable') return { withheld: `testresults.json is not used: ${live.reason}` }
    const conflict = incompatible(live.record)
    if (conflict) return conflict
    const mark = state.voided.find((v) => matches(v, { checksum: content.checksum, identity: live.identity }))
    if (mark) return { withheld: `a check of this content ${mark.reason === 'interrupted' ? 'was interrupted' : 'failed'} at ${mark.at}`, known: live.record }
    return { record: live.record }
  })
}

/** Put contents under test on record, before the test command: `[{ module, dir, checksum, identity }]`. Returns the mark's id. */
export async function beginTesting (pool, contents, { runId, clock = systemClock, platform = hostPlatform() }) {
  const id = crypto.randomUUID()
  const owner = await currentOwner(runId, { platform })
  const prepared = []
  const results = await Promise.allSettled(contents.map(async c => update(pool, c, state => {
    state.testing.push({ id, checksum: c.checksum, identity: identityKnown(state, c), at: clock.iso(), runId, owner, ...(c.remove === false ? { remove: false } : {}) })
    // Include a write that published the mark but failed to sync its directory.
    prepared.push(c)
  })))
  const failed = results.find(r => r.status === 'rejected')
  if (failed) {
    // All writes have settled. The command never started, so remove only
    // this attempt's marks without voiding a record or undoing another drive.
    try { await endTesting(pool, prepared, id, new Map(), { runId, clock }) } catch (error) {
      throw new AggregateError([failed.reason, error], `${failed.reason.message}; testing mark cleanup failed: ${error.message}`)
    }
    throw failed.reason
  }
  return id
}

/** Take the mark off again, voiding each content `voids` names: `Map(module -> { reason, remove })`. Returns what became of the files. */
export async function endTesting (pool, contents, id, voids, { runId, clock = systemClock }) {
  const out = []
  let failure
  for (const c of contents) {
    const v = voids.get(c.module)
    try {
      const said = await update(pool, c, async (state) => {
        state.testing = state.testing.filter((t) => t.id !== id)
        return v ? voidIn(state, { checksum: c.checksum, identity: c.identity, reason: v.reason, runId, remove: v.remove }, clock) : null
      })
      if (said) out.push(said)
    } catch (error) {
      // One unreadable module must not strand the remaining marks.
      failure ??= error
    }
  }
  if (failure) throw failure
  return out
}

/** At the panel's start: every test a dead panel left is settled as an interruption. Returns what became of each. */
export async function sweepTesting ({ clock = systemClock, platform = hostPlatform() } = {}) {
  const out = []
  for (const pool of await fs.readdir(locksRoot()).catch(() => [])) {
    const directory = path.join(locksRoot(), pool, 'content')
    for (const name of (await fs.readdir(directory).catch(() => [])).filter((n) => n.endsWith('.json'))) {
      const state = await readRegularFile(path.join(directory, name), 'utf8').then(JSON.parse, () => null)
      if (!state?.testing?.length) continue
      const before = JSON.stringify(state)
      out.push(...await settleDead(state, { platform, clock }))
      if (JSON.stringify(state) !== before) await writeJson(path.join(directory, name), state)
    }
  }
  return out
}

const EXCLUDED = new Set(['.git', 'node_modules', '.devpanel-lock'])

/** The panel's checksum of a live module, over the files its repository selects (tracked, or new and not ignored), as a revision's is taken. */
export async function liveChecksum (dir, module) {
  const git = async (...args) => (await exec('git', ['-C', dir, ...args], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 64 * 1024 * 1024 })).stdout
  const listed = [...new Set((await git('ls-files', '-co', '--exclude-standard', '-z', '--', '.')).split('\0').filter(Boolean))].filter((rel) => !rel.split('/').some((part) => EXCLUDED.has(part)))
  const files = []
  for (const rel of listed.sort()) {
    const stat = await fs.lstat(path.join(dir, rel)).catch(() => null)
    if (stat?.isFile() || stat?.isSymbolicLink()) files.push({ rel, link: stat.isSymbolicLink() })
  }
  const hashed = await hashFiles(dir, files, { rule: FINGERPRINT_RULE })
  return moduleChecksums(files.map(({ rel }, i) => ({ path: `${module}/${rel}`, mode: hashed[i].mode, contentHash: hashed[i].contentHash })), [module.split('/')[0]])[module] ?? null
}

// A drive can report many passes with the same dependencies. Resolve the
// repositories once, lock them together in source-lock order and hash each
// input once while those locks are held. No hash survives a publication.
export async function writeRecords (pool, records, { runId, clock = systemClock, lockWaitMs = 30_000 }) {
  const sources = new Map()
  const source = async (dir, module) => {
    const key = dir + '\0' + module
    if (sources.has(key)) return sources.get(key)
    const linked = await linkedModule(dir)
    if (linked) throw new Error(linked)
    if (!await fs.stat(dir).then(s => s.isDirectory(), () => false)) throw new Error('the module is not in the live source')
    const { stdout } = await exec('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    const live = { dir, module, common: await fs.realpath(stdout.trim()) }
    sources.set(key, live)
    return live
  }
  const plans = []
  for (const row of records) {
    try {
      const problem = publicationProblem(row)
      if (problem) { plans.push({ skipped: problem }); continue }
      const root = await source(row.dir, row.module)
      const dependencies = []
      const isFramework = collectionMatcher(row.framework?.collections)
      for (const [module, checksum] of row.inputs ?? []) {
        const project = isFramework(module.split('/')[0]) ? row.framework.path : row.projectPath
        const dir = await liveModuleDir(project, module)
        dependencies.push({ source: await source(dir, module), checksum })
      }
      plans.push({ row, root, dependencies })
    } catch (error) { plans.push({ skipped: error.message }) }
  }
  const locks = await acquireSourceLocks([...sources.values()].map(s => s.common), { purpose: 'stored-results', runId, clock, waitMs: lockWaitMs })
  try {
    const results = []
    for (const plan of plans) {
      results.push(plan.skipped ? plan : await publish(pool, plan, runId, clock).catch(error => ({ skipped: error.message })))
    }
    return results
  } finally { await releaseSourceLocks(locks) }
}

export async function writeRecord (pool, row, options) {
  return (await writeRecords(pool, [row], options))[0]
}

function publicationProblem ({ module, identity, record, testedAt, closure, inputs, projectPath }) {
  const problem = recordProblem(record)
  if (problem || moduleOfRecord(record) !== module) return problem ?? 'the record names another module'
  if (identity && identity !== identityOf(record)) return 'the record differs from the tested input identity'
  if (closure !== undefined && (!identity || !/^[0-9a-f]{64}$/.test(closure) || !Array.isArray(inputs))) return 'missing dependency evidence'
  if (inputs !== undefined && (!Array.isArray(inputs) || !path.isAbsolute(projectPath ?? '') ||
      inputs.some(pair => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        pair[0].split('/').length !== 2 || pair[0].split('/').some(s => !s || s === '.' || s === '..') ||
        !/^sha256:[0-9a-f]{64}$/.test(pair[1])))) return 'invalid dependency evidence'
  if (!Number.isFinite(Date.parse(testedAt))) return 'missing test time'
  return null
}

const readChecksum = source => (source.reading ??= liveChecksum(source.dir, source.module))

async function publish (pool, { row, root, dependencies }, runId, clock) {
  const { module, dir, checksum, record, testedAt, closure } = row
  const { common } = root
  return update(pool, { module, dir }, async (state) => {
    const content = { checksum, identity: identityOf(record) }
    const previous = state.written
    if (previous?.checksum === checksum && previous.identity === content.identity && previous.closure === closure &&
        Date.parse(previous.testedAt) > Date.parse(testedAt)) return { skipped: 'a more recent test already published a result' }
    const newer = state.voided.find((v) => matches(v, content) && v.at >= testedAt)
    if (newer) return { skipped: `a later check of this content ${newer.reason === 'interrupted' ? 'was interrupted' : 'failed'} at ${newer.at}` }
    if (await readChecksum(root) !== checksum) return { skipped: 'the module in the live source is not the one that was tested' }
    for (const input of dependencies) {
      if (await readChecksum(input.source) !== input.checksum) return { skipped: 'the live dependency ' + input.source.module + ' differs from the one tested' }
    }
    if (!await exec('git', ['-C', dir, 'check-ignore', '-q', RESULT_FILE]).then(() => true, () => false)) return { skipped: `git does not ignore ${RESULT_FILE} there, so the file would become source` }
    const prepared = path.join(common, `devpanel-${crypto.randomUUID()}.${RESULT_FILE}`)
    try {
      await fs.writeFile(prepared, JSON.stringify(record, null, 2) + '\n', { mode: 0o644, flag: 'wx' })
      await fs.rename(prepared, path.join(dir, RESULT_FILE))
    } finally { await fs.rm(prepared, { force: true }) }
    state.voided = state.voided.filter((v) => !matches(v, content))
    state.written = { ...content, testedAt, at: clock.iso(), runId, ...(closure ? { closure, recordDigest: digest(record) } : {}) }
    return { written: true }
  })
}
