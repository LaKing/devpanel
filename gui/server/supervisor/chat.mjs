// Run supervisor part: the operator's chat with a run's coordinator.
import { resolveProjectPath } from '../project-path.mjs'
import { resumeRun } from '../runtime/launch.mjs'
import { readChat, coordinatorRole, instructionRefusal, chatView, recordInstruction, askCoordinator } from '../runtime/coordinator-chat.mjs'
import { err } from './basics.mjs'

export function chatPart (sup) {
  /*
   * The operator's conversation with a run's coordinator
   * (runtime/coordinator-chat.mjs). Neither kind of message takes the run lock
   * or touches run.json: a question is answered in a fork of the coordinator's
   * session, and an instruction is appended to the run's chat file for the
   * engine to deliver at the coordinator's next turn.
   */
  const asking = new Map() // `${project}/${issueId}/${runId}` -> Map of question id -> fork invocation id, in flight

  /** The live engine when the run is driven here, else a lock-free read of it. */
  async function chatEngine (project, issueId, runId) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const live = sup.active.get(sup.key(project, issueId))
    if (live?.runId === runId && live.engine) return live.engine
    const issue = await sup.holderOf(project, issueId)
    if (issue.packed) throw err(409, 'This issue is archived. Restore it to talk to its runs.')
    return resumeRun({ issuePath: issue.path, runId, harnesses: {}, takeLock: false, configRoot: sup.configRoot, projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null) })
  }

  async function chatHistory ({ project, issueId, runId }) {
    const engine = await chatEngine(project, issueId, runId)
    const entries = await readChat(engine.issuePath, runId)
    const role = coordinatorRole(engine.snapshot)
    const p = role ? engine.run.participants?.[role] : null
    return {
      role,
      model: role ? engine.participantSpec(role).model?.id ?? null : null,
      canAsk: Boolean(p?.session?.id || p?.readSession?.id),
      instructionRefusal: instructionRefusal(engine.run),
      asking: [...(asking.get(`${project}/${issueId}/${runId}`)?.keys() ?? [])],
      entries: chatView(entries, engine.run.steps ?? [], { asking: asking.get(`${project}/${issueId}/${runId}`) ?? new Map() })
    }
  }

  async function instructCoordinator ({ project, issueId, runId, text, actor }) {
    const engine = await chatEngine(project, issueId, runId)
    if (!coordinatorRole(engine.snapshot)) throw err(409, 'this run has no coordinator seat')
    const entry = await recordInstruction({ issuePath: engine.issuePath, runId, run: engine.run, text, actor })
    const view = { ...entry, delivery: 'waiting', carriedBy: [] }
    sup.emit?.({ type: 'chat', project, issueId, runId, entry: view })
    return view
  }

  /** Starts the question and returns once it is recorded; the answer arrives as a `chat` event. */
  async function askCoordinatorQuestion ({ project, issueId, runId, text, actor }) {
    if (sup.shuttingDown) throw err(503, 'the server is shutting down')
    const k = `${project}/${issueId}/${runId}`
    if (asking.get(k)?.size) throw err(409, 'the coordinator is still answering the previous question')
    const engine = await chatEngine(project, issueId, runId)
    const harnesses = await sup.loadHarnesses()
    const inFlight = asking.get(k) ?? new Map()
    asking.set(k, inFlight)
    let recorded
    const ready = new Promise((resolve) => { recorded = resolve })
    const done = askCoordinator(engine, {
      text, actor, harnesses,
      emit: (event) => sup.emit?.({ ...event, project, issueId, runId }),
      onAsking: (id, invocationId) => { inFlight.set(id, invocationId ?? null); recorded(id) }
    }).finally(() => { inFlight.clear(); asking.delete(k) })
    // Validation and "no session yet" fail before anything is recorded.
    const first = await Promise.race([ready, done.then(() => null)])
    if (first === null) await done
    done.catch((error) => console.error('coordinator question failed', error))
    return { questionId: first, state: 'asking' }
  }

  return { chatHistory, instructCoordinator, askCoordinatorQuestion }
}
