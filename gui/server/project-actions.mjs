import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

import { acquire, LockHeld } from './runtime/lock.mjs'
import { runProcess } from './runtime/process.mjs'
import { projectsRoot } from './project-path.mjs'
import { ISSUES_DIR, OUTPUT_MAX_BYTES, TAIL_CHARS, ID_RE, fail, actionsDir, operationDir, writeJson, assertProject, readOperation } from './project-actions/store.mjs'
import { listProjectActions } from './project-actions/catalogue.mjs'
import { actionEnvironment } from './project-actions/environment.mjs'
export { listOperations, readOperation, operationReport } from './project-actions/store.mjs'
export { ACTION_EFFECTS, parseScriptHeader, listProjectActions } from './project-actions/catalogue.mjs'
export { actionEnvironment } from './project-actions/environment.mjs'

/*
 * Project actions: operator scripts that act on the LIVE project checkout, run
 * on this host, with their output streamed and kept.
 *
 * The canonical action is `checkpoint.sh` in the project root. Projects commit
 * through it: it increments the version, adds the files, commits them and
 * publishes when a remote exists, in one script, and it is the only sanctioned
 * way to commit such a checkout. Every project that has a checkpoint.sh is given
 * a `checkpoint` action; `projects/<id>.yaml` can declare more, or override the
 * built-in one, under `actions`.
 *
 * What runs is installed configuration — a script on disk or a saved command —
 * never text supplied by a model or a browser. The caller names an action id.
 * Only an engine caller (the full verification) may append `args`, each a
 * bare flag (ARG_RE), passed as separate words through "$@"; the HTTP route and
 * the CLI never pass any.
 *
 * One operation per project at a time. Its record and its output live under
 * <issues>/<project>/.actions/<operation-id>/ so a browser that opens late, a
 * reconnecting one and a model asking afterwards all read the same bytes.
 * Output is appended before the socket event for it is emitted, like run live
 * output.
 */

// Arguments an engine caller may append (the full verification's `--minor`): flags only, never text.
const ARG_RE = /^--?[a-z][a-z0-9-]*$/
// Operations this process started, so a stop request reaches the right child.
const inflight = new Map()

/**
 * Start an action. Resolves as soon as the operation is recorded and the
 * process is being spawned, with `{ operation, done }`; `done` settles with the
 * final record. An operation already running on the project is refused (409):
 * two checkpoints interleaved on one checkout is exactly what nobody wants.
 */
export async function startProjectAction ({ project, actionId, args = [], root, projectsDir = projectsRoot(), issuesDir = ISSUES_DIR(), emit = () => {}, signal = null, actor = 'operator', frozenFor = null }) {
  if (typeof actionId !== 'string' || !ID_RE.test(actionId)) throw fail('no such action', 404)
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string' && ARG_RE.test(a))) throw fail('action arguments must be bare flags such as --minor')
  const listing = await listProjectActions(project, { root, projectsDir, issuesDir })
  const action = listing.actions.find((a) => a.id === actionId)
  if (!action) throw fail(`project ${project} has no action "${actionId}"`, 404)

  let lock
  try {
    // The effect is published with the lock: a full verification freezing now sees a committing action from the moment
    // it holds the lock, from the panel or the CLI, and waits for it before its snapshot (supervisor.mjs busyActions).
    lock = await acquire(path.join(actionsDir(issuesDir, project), '.lock'), { purpose: 'project-action', detail: { action: action.id, effect: action.effect ?? null } })
  } catch (error) {
    if (error instanceof LockHeld) {
      const running = listing.running
      throw Object.assign(fail(`an action is already running on ${project}${running ? ` (${running.action}, operation ${running.id})` : ''}`, 409), { operationId: running?.id ?? null })
    }
    throw error
  }

  // Panel and supervisor admission (`frozenFor`, the supervisor's in-process freeze) refuse an action declared to commit the
  // checkout of a project a full verification verifies; the command line keeps today's behaviour (execution-contract.md
  // "Full verification freeze"). Read after the lock is held, so no freeze can begin unseen in between.
  if (action.effect === 'commit-checkout' && frozenFor?.(project)) {
    await lock.release().catch(() => {})
    throw Object.assign(fail(`${project} is in a full verification cycle: an action that commits its checkout is refused until the cycle ends`, 409), { code: 'FULL_VERIFICATION_FREEZE' })
  }
  // A cycle's own checkpoint whose cycle was interrupted before it spawned does not run.
  if (signal?.aborted) {
    await lock.release().catch(() => {})
    throw Object.assign(fail('stopped before the action started', 409), { code: 'ACTION_STOPPED' })
  }

  try {
  const startedAt = new Date()
  const id = `${startedAt.toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`
  const dir = operationDir(issuesDir, project, id)
  await fs.mkdir(dir, { recursive: true })
  const recordFile = path.join(dir, 'operation.json')
  const outputFile = path.join(dir, 'output.jsonl')
  const operation = {
    id, project, action: action.id, label: action.label, run: action.run, args: [...args], cwd: action.cwd, source: action.source,
    actor, status: 'running', startedAt: startedAt.toISOString(), endedAt: null, pid: null,
    exitCode: null, signal: null, cancelled: false, timedOut: false, truncated: false, durationMs: null,
    stdoutTail: null, stderrTail: null, error: null
  }
  await writeJson(recordFile, operation)
  emit({ type: 'started', project, operationId: id, action: action.id, operation })

  let seq = 0
  let bytes = 0
  let capped = false
  let chain = Promise.resolve()
  // Appends are serialised and each event is emitted only once its line is on
  // disk, so the backlog and the stream never disagree.
  const append = (kind, text) => {
    chain = chain.then(async () => {
      const marker = ['spawn', 'exit', 'truncated'].includes(kind)
      if (capped && !marker) return
      const entry = { seq: ++seq, at: new Date().toISOString(), kind, text }
      const line = JSON.stringify(entry) + '\n'
      if (!capped && !marker && bytes + Buffer.byteLength(line) > OUTPUT_MAX_BYTES) {
        capped = true
        operation.truncated = true
        const cap = { seq: entry.seq, at: entry.at, kind: 'truncated', text: `output capped at ${OUTPUT_MAX_BYTES} bytes; further output was not kept` }
        await fs.appendFile(outputFile, JSON.stringify(cap) + '\n')
        emit({ type: 'output', project, operationId: id, action: action.id, entry: cap })
        return
      }
      bytes += Buffer.byteLength(line)
      await fs.appendFile(outputFile, line)
      emit({ type: 'output', project, operationId: id, action: action.id, entry })
    }).catch(() => {})
    return chain
  }

  const controller = new AbortController()
  const timeout = AbortSignal.timeout(action.timeoutSeconds * 1000)
  const signals = [controller.signal, timeout, ...(signal ? [signal] : [])]
  inflight.set(`${project}/${id}`, controller)

  const commandLine = args.length ? `${action.run} ${args.join(' ')}` : action.run
  const done = (async () => {
    try {
      // Checked with nothing awaited between it and the spawn: a full verification interrupted while the operation record
      // was written never starts its checkpoint (late-cycle-work).
      if (signal?.aborted) {
        operation.status = 'interrupted'
        operation.cancelled = true
        operation.error = 'stopped before the action started'
        await append('exit', 'stopped before the action started; nothing ran')
        return operation
      }
      const result = await runProcess({
        command: '/bin/bash',
        // Arguments reach the action's command line as separate words, never re-parsed.
        args: args.length ? ['-c', `${action.run} "$@"`, 'devpanel-action', ...args] : ['-c', action.run],
        cwd: action.cwd,
        // Non-interactive by construction: no terminal, no credential prompts, no panel secrets.
        env: actionEnvironment({ DEVPANEL_PROJECT_ACTION: action.id, DEVPANEL_OPERATION_ID: id, GIT_TERMINAL_PROMPT: '0', TERM: 'dumb' }, action.environment),
        signal: AbortSignal.any(signals),
        maxBuffer: 4 * 1024 * 1024,
        observe: {
          onSpawn: ({ pid }) => { operation.pid = pid; append('spawn', `pid ${pid}: ${commandLine} (in ${action.cwd})`) },
          onOutput: (stream, chunk) => { append(stream, chunk) }
        }
      })
      operation.exitCode = result.code
      operation.signal = result.signal
      operation.cancelled = result.cancelled
      operation.timedOut = result.cancelled && timeout.aborted && !controller.signal.aborted && !signal?.aborted
      operation.durationMs = result.durationMs
      operation.stdoutTail = result.stdout.slice(-TAIL_CHARS)
      operation.stderrTail = result.stderr.slice(-TAIL_CHARS)
      operation.status = result.cancelled ? 'interrupted' : result.code === 0 ? 'completed' : 'failed'
      await append('exit', result.cancelled
        ? `interrupted (${operation.timedOut ? `deadline of ${action.timeoutSeconds}s reached` : 'stopped'}); process group terminated`
        : `exit code ${result.code}${result.signal ? ` (signal ${result.signal})` : ''} after ${Math.round(result.durationMs / 1000)}s`)
    } catch (error) {
      operation.status = 'failed'
      operation.error = error.message
      await append('exit', `could not run: ${error.message}`)
    } finally {
      operation.endedAt = new Date().toISOString()
      try {
        await chain
        await writeJson(recordFile, operation)
      } finally {
        inflight.delete(`${project}/${id}`)
        await lock.release()
      }
      emit({ type: 'ended', project, operationId: id, action: action.id, operation })
    }
    return operation
  })()

  return { operation, done }
  } catch (error) {
    await lock.release()
    throw error
  }
}

/** Stop a running operation this process owns. Resolves once the child is confirmed gone. */
export async function stopProjectAction (project, operationId, { issuesDir = ISSUES_DIR() } = {}) {
  assertProject(project)
  const controller = inflight.get(`${project}/${operationId}`)
  if (!controller) {
    const { operation } = await readOperation(project, operationId, { issuesDir })
    if (operation.status !== 'running') return operation
    throw fail('that operation belongs to a process that is no longer running; inspect it before retrying', 409)
  }
  controller.abort()
  // The record is rewritten by the runner once termination is confirmed.
  const deadline = Date.now() + 30000
  while (inflight.has(`${project}/${operationId}`) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
  return (await readOperation(project, operationId, { issuesDir })).operation
}

/** Stop every running project action owned by this process during shutdown. */
export async function stopAllProjectActions (graceMs = 10_000) {
  for (const controller of inflight.values()) controller.abort()
  const deadline = Date.now() + graceMs
  while (inflight.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
}
