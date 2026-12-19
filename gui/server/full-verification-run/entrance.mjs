// Full verification run part: the entrances: the preview with the change list read now, admission of one run at a
// time, and the start in the day's cycle home.
import fs from 'node:fs/promises'
import { changeList, cycleChanges, scopeUnreadable } from '../full-verification.mjs'
import { cycleRecords } from '../runtime/full-verification-drive.mjs'
import { CHANGE_PATHS } from '../runtime/full-verification-snapshot.mjs'
import { PROGRAM } from './view.mjs'

const STOPPED = Symbol('preview stopped')

export function entrancePart (cr) {
  async function changesNow (projects, signal) {
    const entries = []
    for (const project of projects) {
      signal.throwIfAborted()
      const dir = await Promise.resolve().then(() => cr.projectPathOf(project)).catch(() => null)
      if (!dir) { entries.push({ project, atSnapshot: { error: 'the project checkout could not be resolved' } }); continue }
      const checkout = await fs.realpath(dir).catch(() => dir)
      signal.throwIfAborted()
      const reading = await cr.readCheckoutsOf([checkout])
      const checkouts = []
      for (const c of reading.checkouts ?? []) {
        signal.throwIfAborted()
        if (c.error) { checkouts.push({ checkout: c.checkout, error: c.error }); continue }
        const paths = Object.keys(c.paths ?? {}).sort()
        checkouts.push({ checkout: c.checkout, head: await Promise.resolve().then(() => cr.headOf(c.checkout)).catch(() => null), uncommitted: { paths: paths.slice(0, CHANGE_PATHS), total: paths.length } })
      }
      entries.push({ project, atSnapshot: { readAt: cr.clock.iso(), checkouts } })
    }
    signal.throwIfAborted()
    return cycleChanges({ record: { projects: entries }, records: await cycleRecords(cr.verificationDir), projectPathOf: cr.projectPathOf, listIssues: (p, o) => cr.issues.listIssues(p, o), listHomes: cr.issues.listRunHomes ? (p) => cr.issues.listRunHomes(p) : null, clock: cr.clock, signal })
  }

  /**
   * What a cycle started now would do, read-only (AC7): the projects it verifies, what changed in them since the last
   * verification (read now, before any snapshot; the cycle reads it again at its snapshot) and which live runs its freeze
   * would pause. Never throws: a part that cannot be read says so.
   */
  async function preview ({ signal } = {}) {
    const readAt = cr.clock.iso()
    const reading = new AbortController()
    let stop
    const stopped = new Promise((resolve) => {
      stop = () => { resolve(STOPPED); reading.abort() }
    })
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    try {
      return await readPreview({ readAt, reading, stopped })
    } finally {
      signal?.removeEventListener('abort', stop)
    }
  }

  async function readPreview ({ readAt, reading, stopped }) {
    const cancelled = { readAt, scope: null, error: 'Preview stopped before the freeze.' }
    if (reading.signal.aborted) return cancelled
    let scope
    try {
      const read = await Promise.race([cr.fullVerification.scope(), stopped])
      if (reading.signal.aborted) return cancelled
      if (read.unreadable?.length) return { readAt, scope: null, error: `the projects the cycle would verify cannot be decided: ${read.unreadable.map((u) => u.message ?? `${u.path} (${u.code ?? 'error'})`).join('; ')}` }
      scope = read.projects
    } catch (error) {
      return { readAt, scope: null, error: error.message }
    }
    const freeze = cr.supervisor.freezeCandidates?.(scope) ?? { wouldPause: [], mayContinue: [], pending: [] }
    let disarm = null
    const timedOut = new Promise((resolve) => { disarm = cr.clock.after(cr.changesMs, () => { resolve(null); reading.abort() }) })
    let changes
    try {
      const computed = await Promise.race([Promise.resolve().then(() => {
        reading.signal.throwIfAborted()
        return cr.changesOf ? cr.changesOf(scope) : changesNow(scope, reading.signal)
      }), timedOut, stopped])
      if (computed === STOPPED) return cancelled
      changes = computed ? changeList({ changes: computed }) : { state: 'failed', error: `not computed within ${Math.round(cr.changesMs / 1000)} s` }
    } catch (error) {
      changes = { state: 'failed', error: error.message }
    } finally {
      disarm?.()
    }
    return { readAt, basis: 'read now, before any snapshot: the cycle reads what changed again when it snapshots each checkout', scope, changes, ...freeze }
  }

  /** Refused before anything is reserved: one cycle at a time, and one Full verification run at a time in this process. */
  async function admit () {
    if (cr.driving.size) throw Object.assign(new Error(`a Full verification run is already being driven (${[...cr.driving].join(', ')})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', started: false, retryable: true })
    const latest = await cr.fullVerification.latest().catch(() => null)
    if (latest?.active) throw Object.assign(new Error(`a full verification cycle is already running (${latest.cycle?.id ?? 'unknown'})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', cycleId: latest.cycle?.id ?? null, started: false, retryable: true })
  }

  /** Whether a Full verification run is being started or driven by this process (the delivery check waits for it). */
  // An entrance's note stands from before its run is reserved until drive() takes it: a run reserved but not yet driven
  // counts while the supervisor holds it live (a reservation whose launch failed holds nothing).
  const handedOver = () => [...cr.entrances.keys()].some((k) => { const i = k.indexOf('/'); return cr.supervisor.isActive?.(k.slice(0, i), k.slice(i + 1)) ?? false })

  const busy = () => cr.starting > 0 || cr.driving.size > 0 || handedOver()

  /**
   * An entrance (POST /api/verification/start, the delivery check): start the Full verification
   * playbook run in the day's cycle home. Refused before anything is reserved when a cycle or such a run is live or the
   * scope cannot be read. Returns the run.
   */
  async function startEntrance ({ trigger, by, deliveries = null }) {
    // Another entrance being admitted, or its run reserved and not yet driven: this one is refused before it touches
    // anything, so it can never overwrite or remove that entrance's note (and with it the cycle's trigger).
    if (busy()) throw Object.assign(new Error('a Full verification run is already being started'), { status: 409, code: 'FULL_VERIFICATION_RUNNING', started: false, retryable: true })
    cr.starting++
    try {
      await admit()
      const read = await cr.fullVerification.scope()
      // The cycle's own refusal (503, as startCycle gives it): the configuration cannot be read now, which may pass.
      if (read.unreadable?.length) throw Object.assign(scopeUnreadable(read.unreadable), { started: false, retryable: true })
      // The holder's project: the first of the scope, else the first project (a cycle with an empty scope still runs).
      const ids = (list) => list.map((p) => p?.id ?? p).filter((id) => typeof id === 'string').sort()
      const project = ids(read.projects ?? [])[0] ?? ids(await cr.issues.listProjects())[0]
      if (!project) throw Object.assign(new Error('there is no project to hold the Full verification run'), { status: 409, code: 'FULL_VERIFICATION_NO_PROJECT', started: false, retryable: false })
      const date = cr.clock.iso().slice(0, 10)
      const home = await cr.issues.ensureCycleHome(project, date, `# Full verification ${date}\n\nThe Full verification playbook runs this home holds were started by an entrance: by hand (POST /api/verification/start, the dashboard) or, where configured, after a number of deliveries per stage. Each run is one full verification cycle.\n`)
      const k = `${project}/${home.id}`
      const note = { trigger, by, deliveries }
      cr.entrances.set(k, note)
      let started
      try {
        started = await cr.supervisor.start({ project, issueId: home.id, playbookId: PROGRAM, runOptions: {} })
      } catch (error) {
        // Only this entrance's own note goes.
        if (cr.entrances.get(k) === note) cr.entrances.delete(k)
        throw error
      }
      return { run: { project, issueId: home.id, runId: started.runId }, status: started.status }
    } finally {
      cr.starting--
    }
  }

  return { preview, admit, busy, startEntrance }
}
