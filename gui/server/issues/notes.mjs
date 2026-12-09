// Issue storage part: notes and references: note files, what a reference may be, and the engine's notes kept beside an archived issue
// until it is restored.
import { writeJson } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { withIssueLock } from '../issue-locks.mjs'
import { archiveState } from '../issue-archive.mjs'
import { archivedIdHolders, bundleFiles, packedSummary } from '../issue-bundle.mjs'

export function notesPart (store) {
  /*
   * What a note may be written as.
   *
   * Every one of these is stored as bytes and served as a download, and shown in
   * the panel as text — including .html, which is never handed to the browser as
   * markup. The extension records what the author meant it to be; it does not
   * change how anything treats it.
   */
  const NOTE_FORMATS = { md: 'note.md', txt: 'note.txt', html: 'note.html' }

  function noteFilename (format) {
    const key = String(format ?? 'md').trim().toLowerCase().replace(/^\./, '')
    const file = NOTE_FORMATS[key]
    if (!file) {
      throw new store.IssueError(`unknown text format "${format}" — use ${Object.keys(NOTE_FORMATS).join(', ')}`, 400)
    }
    return file
  }

  /**
   * A reference someone added: a URL, or a path on a machine.
   *
   * Both are useful for different reasons. A link points at a ticket or a build; a
   * path points at the log or the directory the work is actually about, and since
   * the coordinator is told to read the issue folder, a path is often the more
   * directly usable of the two.
   *
   * What is refused is a scheme the browser would execute. `javascript:` and
   * `data:` in a list the panel renders is script injection with extra steps, so
   * the check happens here, where the value becomes durable, rather than relying on
   * every later reader to be careful.
   */
  function classifyReference (value) {
    const raw = String(value ?? '').trim()
    if (!raw) return null

    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)
    if (scheme) {
      const name = scheme[1].toLowerCase()
      if (name === 'http' || name === 'https') {
        let parsed
        try { parsed = new URL(raw) } catch { throw new store.IssueError(`not a URL: ${raw}`, 400) }
        return { kind: 'url', href: parsed.href, label: parsed.hostname + parsed.pathname }
      }
      if (name === 'file') {
        // Recorded as the path it names: a file:// link is not followable from a
        // browser, but the path is exactly what an agent needs.
        let parsed
        try { parsed = new URL(raw) } catch { throw new store.IssueError(`not a URL: ${raw}`, 400) }
        return { kind: 'path', path: decodeURIComponent(parsed.pathname) }
      }
      throw new store.IssueError(
        `"${name}:" links cannot be added — use http, https, or a filesystem path`, 400)
    }

    // A path on some machine. Not checked for existence: the machine that matters
    // is often not this one, and a path that does not resolve here is still the
    // right thing to write down.
    if (raw.startsWith('/') || raw.startsWith('~/') || raw.startsWith('./') || raw.startsWith('../')) {
      return { kind: 'path', path: raw }
    }

    throw new store.IssueError(
      `cannot tell what "${raw}" refers to — give a full http(s) URL or an absolute path`, 400)
  }

  const readArchivedNotes = (project, id) => fs.readFile(bundleFiles(store.ISSUES_DIR, project, id).notes, 'utf8').then(JSON.parse, () => [])

  // A folder answers for itself, whatever a bundle of its id holds.
  async function isArchived (project, id) {
    const dir = path.join(store.ISSUES_DIR, project, id)
    if (await fs.stat(dir).then(() => true, () => false)) return Boolean(await archiveState(dir))
    return Boolean(await packedSummary(store.ISSUES_DIR, project, id))
  }

  /**
   * A note the engine owes an issue, whatever state the issue is in. An ordinary
   * step, or, for an archived issue, kept beside it (issue-bundle.mjs): archiving
   * refuses new steps and the bundle stays as it was verified. Keyed by
   * invocationId in both places, so writing it again rewrites it. A restore turns
   * the kept ones into steps; `archivedNotes` shows them until then.
   *
   * The kept file is written under the id's bundle lock, which pack, restore and delete
   * hold for their whole operation, and decided again under it: an issue deleted
   * meanwhile (no folder, no bundle) gets nothing written and answers 404.
   */
  async function createEngineNote (project, id, { name, text, invocationId }) {
    await store.requireProject(project)
    if (typeof id !== 'string' || !store.ISSUE_PATTERN.test(id)) throw new store.IssueError('no such issue', 404)
    store.requireOwnId(project, id)
    let lastError = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!await isArchived(project, id)) {
        try {
          return { where: 'step', step: (await store.createStep(project, id, { name, text, invocationId })).number }
        } catch (error) {
          // Busy, moved or archived meanwhile: decided below, under the bundle lock.
          if (error.status !== 409 && error.status !== 404) throw error
          lastError = error
        }
      }
      const { dir, lock, notes } = bundleFiles(store.ISSUES_DIR, project, id)
      await fs.mkdir(dir, { recursive: true })
      const where = await withIssueLock(lock, { purpose: 'archived-notes', waitMs: 10000, mkdir: true }, async () => {
        const folder = path.join(store.ISSUES_DIR, project, id)
        // A folder answers for itself, whatever a bundle of its id holds.
        if (await store.folderExists(folder)) { if (!await archiveState(folder)) return 'step' } else if (!(await archivedIdHolders(store.ISSUES_DIR, project, id)).length) {
          throw new store.IssueError('no such issue', 404)
        }
        const kept = await readArchivedNotes(project, id)
        const note = { name, text, invocationId, at: new Date().toISOString() }
        await writeJson(notes, [...kept.filter((n) => n.invocationId !== invocationId), note])
        return 'archive'
      })
      if (where === 'step') continue
      // A restore may have finished between the two: nothing would come for this one.
      if (!await isArchived(project, id)) await drainArchivedNotes(project, id)
      return { where: 'archive' }
    }
    throw lastError ?? new store.IssueError('the issue kept changing while a note was written; try again', 409)
  }

  /**
   * Kept notes of a restored issue become its steps. Without an id, of every restored issue of the project (a restore that died midway).
   * Under the id's bundle lock (then the folder's step lock, through createStep), decided again there.
   */
  async function drainArchivedNotes (project, id = null) {
    const { dir } = bundleFiles(store.ISSUES_DIR, project, id ?? 'x')
    const ids = id ? [id] : (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.notes.json')).map((n) => n.slice(0, -'.notes.json'.length))
    for (const issueId of ids) {
      const file = bundleFiles(store.ISSUES_DIR, project, issueId).notes
      if (!await fs.stat(file).then(() => true, () => false)) continue
      await withIssueLock(bundleFiles(store.ISSUES_DIR, project, issueId).lock, { purpose: 'archived-notes', waitMs: 10000, mkdir: true }, async () => {
        if (await isArchived(project, issueId)) return
        // Still held by a bundle: the notes are that issue's, not a folder's that shares its id.
        if ((await archivedIdHolders(store.ISSUES_DIR, project, issueId)).length) return
        if (!await store.folderExists(path.join(store.ISSUES_DIR, project, issueId))) return
        for (const { name, text, invocationId } of await readArchivedNotes(project, issueId)) await store.createStep(project, issueId, { name, text, invocationId })
        await fs.rm(file, { force: true })
      })
    }
  }

  /** Links and paths, as markdown: links followable, paths as literal text. */
  function renderLinks (entries) {
    const lines = []
    for (const entry of entries) {
      const value = typeof entry === 'string' ? entry : entry?.url ?? entry?.path ?? ''
      const ref = classifyReference(value)
      if (!ref) continue
      if (ref.kind === 'url') {
        const label = String(entry?.label ?? '').trim() || ref.label
        lines.push(`- [${label.replace(/[[\]]/g, '')}](${ref.href})`)
      } else {
        // A path is written as code, not as a link: a browser cannot follow it, and
        // dressing it as something clickable would promise that it could.
        lines.push(`- \`${ref.path}\``)
      }
    }
    if (!lines.length) return ''
    const NL = String.fromCharCode(10)
    return `# Links and paths${NL}${NL}${lines.join(NL)}${NL}`
  }

  return { NOTE_FORMATS, noteFilename, classifyReference, readArchivedNotes, createEngineNote, drainArchivedNotes, renderLinks }
}
