// Issue storage part: steps of an issue: reading and listing them, which run owns a step, creating one, and its attached files.
import { withStepReservation } from '../step-allocation.mjs'
import { writeAtomic, readRegularFile } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { withIssueLock } from '../issue-locks.mjs'
import { requireUnarchived } from '../issue-archive.mjs'

export function stepsPart (store) {
  async function readStep (dir, entryName) {
    const [, number, slug] = store.STEP_PATTERN.exec(entryName)
    const stepDir = path.join(dir, entryName)

    let files = []
    try {
      const entries = await fs.readdir(stepDir, { withFileTypes: true })
      files = await Promise.all(entries.map(async (entry) => {
        let size = null
        let modified = null
        try {
          const stat = await fs.stat(path.join(stepDir, entry.name))
          size = stat.isFile() ? stat.size : null
          modified = stat.mtimeMs
        } catch { /* vanished mid-read */ }
        return { name: entry.name, directory: entry.isDirectory(), size, modified }
      }))
      files.sort((a, b) => a.name.localeCompare(b.name))
    } catch { /* unreadable step folder */ }

    return {
      id: entryName,
      number,
      slug,
      name: slug.replace(/-/g, ' '),
      path: stepDir,
      files
    }
  }

  /** Steps in order — the number is the order they were taken in. */
  async function listSteps (project, id) {
    const dir = await store.issueDir(project, id)

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }

    const [steps, owners] = await Promise.all([
      Promise.all(entries
        .filter((entry) => entry.isDirectory() && store.STEP_PATTERN.test(entry.name))
        .map((entry) => readStep(dir, entry.name))),
      stepOwners(dir)
    ])

    // Which run a step belongs to — its turns, and its result entry — so the
    // folder can be read run by run. A step no run claims (the report, notes,
    // answers) has none.
    return steps.map((step) => ({ ...step, run: owners.get(step.number) ?? null }))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  /*
   * Step number → the run it belongs to. Read from the runs' own records (the
   * step folders hold only what was said, by design), plus each run's result
   * entry, recognised by its reservation key. Cached per run.json version.
   */
  const ownerCache = new Map()

  async function stepOwners (dir) {
    const owners = new Map()
    let names = []
    try {
      names = (await fs.readdir(path.join(dir, 'runs'), { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-')).map((e) => e.name)
    } catch { /* no runs */ }
    for (const runId of names) {
      const file = path.join(dir, 'runs', runId, 'run.json')
      let stat
      try { stat = await fs.stat(file) } catch { continue }
      let cached = ownerCache.get(file)
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        let run
        // Non-blocking, regular files only: the start preview reads the issue through here, and a FIFO is skipped.
        try { run = JSON.parse(await readRegularFile(file, 'utf8')) } catch { continue }
        const playbook = run.playbook?.title ?? run.playbook?.id ?? null
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, runId, playbook, startedAt: run.startedAt ?? null,
          steps: (run.steps ?? []).map((st) => [String(st.number).padStart(3, '0'), st.role ?? null]) }
        if (ownerCache.size >= store.SUMMARY_CACHE_LIMIT) ownerCache.delete(ownerCache.keys().next().value)
        ownerCache.set(file, cached)
      }
      for (const [number, role] of cached.steps) owners.set(number, { runId, playbook: cached.playbook, startedAt: cached.startedAt, role, kind: role === 'operator' ? 'answer' : 'turn' })
    }
    let reservations = []
    try { reservations = JSON.parse(await readRegularFile(path.join(dir, '.step-reservations.json'), 'utf8')) } catch { /* none */ }
    for (const r of Array.isArray(reservations) ? reservations : []) {
      const m = /^run-result:(.+)$/.exec(r?.invocationId ?? '')
      if (!m) continue
      const turn = [...owners.values()].find((o) => o.runId === m[1])
      owners.set(String(r.number).padStart(3, '0'), { runId: m[1], playbook: turn?.playbook ?? null, startedAt: turn?.startedAt ?? null, role: null, kind: 'result' })
    }
    return owners
  }

  /** Bytes a single attachment may occupy. */
  const MAX_FILE_BYTES = Number(process.env.DEVPANEL_MAX_FILE_BYTES ?? 25 * 1024 * 1024)

  /**
   * A filename that can only ever name a file inside the step folder.
   *
   * Rejected rather than rewritten: silently turning `../../etc/passwd` into
   * `etc_passwd` stores the file under a name the uploader never chose, and hides
   * that something tried.
   */
  function safeFilename (name) {
    const value = String(name ?? '').trim()
    if (!value) throw new store.IssueError('a filename is required', 400)
    if (value.length > 200) throw new store.IssueError('that filename is too long', 400)
    if (value === '.' || value === '..') throw new store.IssueError('invalid filename', 400)
    if (value.includes('/') || value.includes('\\')) throw new store.IssueError('a filename cannot contain a path', 400)
    // eslint-disable-next-line no-control-regex -- control characters in a filename are never legitimate
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new store.IssueError('invalid filename', 400)
    if (value.startsWith('.')) throw new store.IssueError('a filename cannot start with a dot', 400)
    return value
  }

  async function stepFolder (project, id, number) {
    const dir = await store.issueDir(project, id)
    const steps = await listSteps(project, id)
    const step = steps.find((s) => s.number === String(number))
    if (!step) throw new store.IssueError('no such step', 404)
    return { dir, folder: path.join(dir, step.id), step }
  }

  /** Attach a file to a step. */
  async function addStepFile (project, id, number, filename, bytes) {
    const safe = safeFilename(filename)
    const { dir, folder } = await stepFolder(project, id, number)

    if (!Buffer.isBuffer(bytes)) throw new store.IssueError('no file content was sent', 400)
    if (bytes.length === 0) throw new store.IssueError('that file is empty', 400)
    if (bytes.length > MAX_FILE_BYTES) {
      throw new store.IssueError(`that file is larger than the ${Math.round(MAX_FILE_BYTES / 1048576)}MB limit`, 413)
    }

    const target = path.join(folder, safe)
    // Belt and braces: the name was validated, and the resolved path is checked
    // against the folder it must not leave.
    if (path.dirname(path.resolve(target)) !== path.resolve(folder)) {
      throw new store.IssueError('invalid filename', 400)
    }

    // Under the issue's step lock, as every step write: pack, restore and delete hold it throughout.
    await withIssueLock(path.join(dir, '.step-alloc.lock'), { purpose: 'step-file', waitMs: 10000, doing: 'attaching a file' }, async () => {
      await requireUnarchived(dir)
      await fs.writeFile(target, bytes)
    })
    return readStep(dir, path.basename(folder))
  }

  /** Read one file out of a step, for download. */
  async function readStepFile (project, id, number, filename) {
    const safe = safeFilename(filename)
    const { folder } = await stepFolder(project, id, number)
    const target = path.join(folder, safe)
    if (path.dirname(path.resolve(target)) !== path.resolve(folder)) {
      throw new store.IssueError('invalid filename', 400)
    }
    try {
      const [bytes, stat] = await Promise.all([fs.readFile(target), fs.stat(target)])
      return { name: safe, bytes, size: stat.size }
    } catch {
      throw new store.IssueError('no such file', 404)
    }
  }

  /**
   * Add the next step. Numbering continues from the highest existing step, so
   * steps stay ordered even if an earlier one was renamed or removed by hand.
   */
  /**
   * Allocate a step.
   *
   * Numbers are claimed by a durable RESERVATION, not merely by a folder existing.
   * Scanning folders alone means a reservation whose folder has not been created
   * yet is invisible, and the next writer takes the same number — producing
   * 000-audit-plan alongside 000-fix.
   *
   * `invocationId` makes the whole operation idempotent: a retry after a crash
   * resumes the same reservation instead of allocating again. Every path runs
   * under the shared allocation lock, including the resume.
   */
  async function createStep (project, id, {
    name, response = null, text = null, format = 'md', links = null, invocationId = null, onReserve = null,
    // How long to wait behind the step lock, and whether the caller holds it already (a restore's drain).
    lockWaitMs = 10000, stepLockHeld = false
  } = {}) {
    const dir = await store.issueDir(project, id)
    // Naming a note is work the author should not have to do to write one down.
    // Agent turns always carry a name; a person adding material need not.
    const { slug } = store.requireName(name?.trim() ? name : 'note', 'a step')
    const noteFile = text ? store.noteFilename(format) : null

    return withStepReservation(dir, {slug, invocationId, onReserve, waitMs: lockWaitMs, held: stepLockHeld}, async entry => {
      const folder = path.join(dir, entry.folder)
      await fs.mkdir(folder, { recursive: true })

      // An agent's step holds its response and nothing else — execution metadata
      // lives under runs/<run-id>/, never in here. A step a person writes holds
      // what they put in it: a note, links, and attached files. The coordinator is
      // told to read the issue folder, so all of it reaches the work.
      if (response !== null) {
        await writeAtomic(path.join(folder, 'response.md'), response)
      }
      if (text) await fs.writeFile(path.join(folder, noteFile), store.endWithNewline(text), 'utf8')
      if (links?.length) await fs.writeFile(path.join(folder, 'links.md'), store.renderLinks(links), 'utf8')

      return readStep(dir, entry.folder)
    })
  }

  return { listSteps, MAX_FILE_BYTES, safeFilename, addStepFile, readStepFile, createStep }
}
