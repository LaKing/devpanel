import { classifyFailure } from './runtime/failure.mjs'
import { settled } from './issue-family.mjs'
import { standing } from './ready-queue.mjs'
import { writeAtomic } from './runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseSupervisorResponse } from './supervisor-response.mjs'
import { createLedger } from './runtime/ledger.mjs'
import { admits, loadPolicy } from './runtime/spending-policy.mjs'
import { createWakeFilter, DEFAULT_MAX_DEFER_MS, normaliseCampaign } from './decisions/wake-filter.mjs'
import { createStartGate, migrateStartLimits, accumulateHistory, emptyHistory } from './supervisor-starts.mjs'
import { runlessFence } from '../../harness/fence.mjs'
import { readLiveView } from './runtime/store.mjs'
import { RESEND_AFTER_CHARS } from './supervisor-context.mjs'
import { chatFileName, createChat } from './supervisor-chat.mjs'
import { INSTRUCTIONS } from './top-supervisor/instructions.mjs'
import { fail, OPEN_RUN, SETTLE_INTERVAL_MS } from './top-supervisor/basics.mjs'
import { persistencePart } from './top-supervisor/persistence.mjs'
import { actionsPart } from './top-supervisor/actions.mjs'
import { readingPart } from './top-supervisor/reading.mjs'
import { drivePart } from './top-supervisor/drive.mjs'
import { consultsPart } from './top-supervisor/consults.mjs'
import { isOpen, questionsPart } from './top-supervisor/questions.mjs'
import { reviewWakesPart } from './top-supervisor/review-wakes.mjs'
import { pollPart } from './top-supervisor/poll.mjs'
export { supervisorCatalog } from './top-supervisor/catalog.mjs'
export { startPreviews } from './top-supervisor/start-preview.mjs'
export { readingPart }
export { releaseAuthorization } from './top-supervisor/basics.mjs'
const OWN_FAILURE_BASE_MS = Number(process.env.DEVPANEL_SUPERVISOR_RETRY_MS ?? 30_000)
const SYSTEM_CLOCK = { now: () => Date.now(), setInterval, clearInterval }

export async function createTopSupervisor ({ dir, models, adapter, tools, emit = () => {}, pollMs = 3000, queueIdleMs = pollMs * 10, decisions = null, maxDeferMs = DEFAULT_MAX_DEFER_MS, resendAfterChars = RESEND_AFTER_CHARS,
  // Counts of non-approving rounds of one review loop that wake the supervisor (host settings supervisor.reviewRoundWakes), read at each use.
  reviewRoundWakes = () => [3],
  // How state.json is written: a test can hold a write to see what waits for it.
  writeState = writeAtomic,
  // The first wait after a failed call of its own; it doubles up to OWN_FAILURE_MAX_MS.
  ownFailureBaseMs = OWN_FAILURE_BASE_MS,
  // The time the polls, the start gate and the ready queue read, and the timer the polls run on: a test hands in its own.
  clock = SYSTEM_CLOCK,
  // How long without a reading of the ready queue before the handoff record takes its own (handoffs.mjs).
  handoffTickMs = 30_000 }) {
  // What this function shares with its parts (./top-supervisor/): parameters first, then its own state and functions,
  // then each part's (installed below, before the set-up code that calls them). A part reads all of it as `ts.name`.
  const ts = { dir, adapter, tools, emit, pollMs, queueIdleMs, maxDeferMs, resendAfterChars, reviewRoundWakes, writeState, ownFailureBaseMs, clock, handoffTickMs }
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'state.json')
  ts.state = undefined
  try { ts.state = JSON.parse(await fs.readFile(file, 'utf8')) } catch (e) {
    if (e.code !== 'ENOENT') throw e
    ts.state = { status: 'stopped', session: null, model: null, queue: [], ownedRuns: [], previews: {}, calls: 0, starts: 0, costUsd: 0, unknownCostCalls: 0, history: emptyHistory() }
  }
  // The conversation, beside the state (supervisor-chat.mjs): loaded, or migrated from a state that still holds it, below.
  ts.chat = createChat({ dir, file: chatFileName(ts.state.chatFile) })
  let chain = Promise.resolve()
  ts.task = null
  ts.controller = null
  ts.timer = null
  ts.closing = false
  ts.asking = null
  let pollPending = false
  // The drive may start only once Start has made the activation's controller (kick).
  ts.activationReady = false
  // The call the drive is preparing or making now: a review-rounds record claimed by it is in flight.
  ts.currentInvocation = null
  // The state write that first held each admitted review-rounds event (insertReviewWake): admission answers after it.
  const recordWrites = new Map()
  // The running activation is ending because of the supervisor itself, not on an operator's Stop (settleStop).
  ts.ownEnding = false
  // The service is shutting down (shutdown()): the activation ends, its runs are the run supervisor's to stop as
  // `service-shutdown` and to resume at the next start (supervisor.shutdown, resumeInterrupted). Stopping them here
  // made them an operator's stop: never resumed, and a writing turn's partial edit quarantined the run.
  ts.serviceEnding = false
  // Moved at each fork's start and end: a main call it overlapped cannot claim its own token delta.
  ts.forkMarks = 0
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p }
  // Beside the state, never inside it: a New session rewrites state.json and must
  // not be able to touch what was reserved or spent. Read here, before anything
  // can ask about them, so the view can always answer.
  const ledger = createLedger({ file: path.join(dir, 'ledger.jsonl') })
  await ledger.load()
  const spending = await loadPolicy(path.join(dir, 'spending-policy.json'))

  Object.assign(ts, { file, recordWrites, serial, ledger, spending })
  Object.assign(ts, persistencePart(ts), actionsPart(ts), readingPart(ts), drivePart(ts), consultsPart(ts), questionsPart(ts), reviewWakesPart(ts), pollPart(ts))
  const {
    costReading, view, brief, save, promptFile, keepPrompt, accountCall, message, liveFile, liveRecorder, rearmConsults, kick, resolveReviewWakes,
    admissions, admitReviewRounds, finish, settleStop, poll, autoStart, openQuestions, recheckQuestions
  } = ts
  /*
   * A state written before the chat moved out holds it as `messages`, and one written before prompts moved
   * out carries a prompt on every reply and recorded failure. Such a state is the authority, and is migrated
   * in this order, so a crash anywhere leaves it to be migrated again at the next start: (1) every prompt to
   * its file and out of the entry, in memory (a prompt that cannot be kept stops the load, nothing written
   * yet); (2) the chat file written whole from those entries, so no prompt can reach it; (3) the state saved
   * without the chat, which ends it.
   */
  {
    const legacy = Array.isArray(ts.state.messages)
    if (!legacy) await ts.chat.load()
    const messages = legacy ? ts.state.messages : ts.chat.entries
    let moved = 0
    for (const entry of [...messages, ...(ts.state.failureHistory ?? []), ...(ts.state.pending ? [ts.state.pending] : [])]) {
      if (typeof entry?.prompt !== 'string') continue
      if (entry.invocationId) await keepPrompt(entry.invocationId, entry.prompt)
      entry.promptBytes = entry.prompt.length
      delete entry.prompt
      moved++
    }
    if (legacy || moved) await ts.chat.rewrite(messages)
    if (legacy) delete ts.state.messages
    if (legacy || moved || ts.state.chatFile !== ts.chat.file) { ts.state.chatFile = ts.chat.file; await save() }
  }
  if (await migrateStartLimits(ts.state, dir)) await save()
  // Advisory decisions borrow this ledger: one writer per file per process.
  const decisionSpending = () => ({
    ledger,
    admit: ({ subject, maxCostUsd }) => spending.active ? admits({ policy: spending.policy, usage: ledger.usage(), subject, maxCostUsd }) : { ok: true }
  })
  // The wake filter (decisions/wake-filter.mjs), only when the server wires a provider.
  const wakeFilter = decisions ? createWakeFilter({ advisor: decisions({ spending: decisionSpending }), dir: path.join(dir, 'decisions') }) : null
  Object.assign(ts, { wakeFilter })
  const startGate = createStartGate({ getState: () => ts.state, save, tools, stopping: () => ts.closing || ts.controller?.signal.aborted, ledger, policy: spending, clock })
  Object.assign(ts, { startGate })
  /*
   * Settlement is accounting, not activity. It used to happen only in the
   * active poll, so a run that finished while the supervisor was stopped kept
   * its reservation outstanding — counted in full against the spending windows —
   * until the next activation. This slow timer settles whatever has finished,
   * whatever the supervisor's status; while active the poll does it anyway.
   */
  const settler = setInterval(() => {
    if (ts.closing || ts.state.status === 'active' || !ts.state.launches?.some((a) => a.status === 'started')) return
    serial(() => startGate.refresh()).catch(() => { /* retried next tick */ })
  }, SETTLE_INTERVAL_MS)
  settler.unref()
  // Whatever the supervisor's status: its issue may be settled by anyone, at any time.
  const questionCheck = setInterval(() => { recheckQuestions() }, SETTLE_INTERVAL_MS)
  questionCheck.unref()
  const watcher = tools.handoffs ? clock.setInterval(() => { ts.watchHandoffs() }, handoffTickMs) : null
  watcher?.unref?.()
  const legacyCommand = ts.state.model?.harness
  const legacySpawnError = `could not start "${legacyCommand}": spawn ${legacyCommand} ENOENT`
  if (ts.state.status === 'recovery-required' && ts.state.pending?.kind === 'model' &&
      ['claude','codex'].includes(legacyCommand) && ts.state.reason === legacySpawnError &&
      ts.chat.entries.at(-1)?.role === 'system' && ts.chat.entries.at(-1)?.text === legacySpawnError) {
    ts.state.failureHistory ??= []
    ts.state.failureHistory.push({ ...ts.state.pending, error: ts.state.reason, code: 'ENOENT', started: false, migrated: true })
    ts.state.pending = null
    ts.state.unknownCostCalls = Math.max(0, ts.state.unknownCostCalls - 1)
    ts.state.spawnFailures = (ts.state.spawnFailures ?? 0) + 1
    ts.state.status = 'stopped'
    ts.state.reason = 'CLI launch failed before a process started. No model call was made. Ready to retry.'
    message('system', ts.state.reason)
    await save()
  }
  // A review-rounds event claimed by a call this process never finished: delivered if its reply is in the chat.
  resolveReviewWakes()
  if (['active', 'working', 'stopping'].includes(ts.state.status)) {
    ts.state.status = ts.state.pending ? 'recovery-required' : 'stopped'
    message('system', ts.state.pending ? 'Server restarted during an operation. Automatic replay is blocked; the pending operation must be reconciled before this session can restart.' : 'Server restarted. Session retained; press Start to continue.')
    await save()
  }

  rearmConsults()
  recheckQuestions()
  return {
    /** Look now, not at the next tick: an issue was just archived or decided. Never rejects. */
    recheckQuestions,
    autoStart,
    admitReviewRounds,
    /**
     * A full verification cycle ended (full-verification.mjs onEnded): queued as a `verification-ended`
     * event, which always wakes (wake-filter.mjs), with its outcome and where each entry's evidence is.
     * The cycle resolved nothing; what its evidence settles is the supervisor's to decide. Kept in the
     * queue while the supervisor is not active, for its next start.
     */
    noteVerification: (notice) => serial(async () => {
      ts.state.queue.push({ type: 'verification-ended', ...notice })
      await save()
      kick()
    }),
    get: view,
    status: brief,
    // The one ledger writer in this process, lent to advisory decisions so their
    // calls are reserved, admitted and settled in the same windows as the rest.
    decisionSpending,
    models: async () => (await models()).map(m=>({
      id:m.id, title:m.title, harness:m.harness,
      verification:m.verification?.status ?? 'unverified',
      launchReady:m.verification?.status === 'verified',
      blockedReason:m.verification?.status === 'verified' ? null : 'Runtime access has not been verified. Verify this roster entry before starting.'
    })),
    /*
     * The campaign's scope, declared by an operator: what makes an issue-list change
     * outside it without any provider. Taken in any status, because Stop also stops
     * owned runs and a campaign assigned mid-activation must not cost them. The model
     * has no action for this: it would be silencing its own wakes.
     */
    setCampaign: ({ campaign, actor } = {}) => serial(async () => {
      const scope = normaliseCampaign(campaign)
      if (scope?.projects.length) {
        const onPanel = (await tools.projects()).map((p) => p.id ?? p.name)
        if (scope.projects.some((p) => !onPanel.includes(p))) throw fail('Unknown project in campaign')
      }
      const by = typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 120) : 'operator'
      ts.state.campaign = scope ? { ...scope, by, at: new Date().toISOString() } : null
      message('system', scope
        ? `Campaign scope set by ${by}: ${scope.projects.length ? `projects ${scope.projects.join(', ')}` : 'all projects'}${scope.leaveReporters.length ? `; reports from ${scope.leaveReporters.join(', ')} left to others` : ''}.`
        : `Campaign scope cleared by ${by}.`)
      await save()
      return view()
    }),
    start: (options) => serial(async () => {
      if (ts.closing) throw fail('Supervisor service is shutting down', 409)
      // A Stop that left a run to recover holds the session only while that run still asks for recovery: once a
      // person has recovered or abandoned it, nothing is uncertain any more and Start continues the session.
      // A pending operation of the supervisor's own is another matter: that still takes New session.
      if (ts.state.status === 'recovery-required' && !ts.state.pending) {
        const waiting = []
        for (const r of ts.state.ownedRuns) {
          try {
            const run = await tools.getRun(r.project, r.issueId, r.runId)
            if (run.recovery?.required || run.blockedReason === 'recovery-required') waiting.push(r.runId)
          } catch (e) { if (e.status !== 404) waiting.push(r.runId) }
        }
        if (waiting.length) throw fail(`Supervisor is recovery-required: run ${waiting.join(', ')} still requires recovery (or cannot be read). Recover or abandon it, then Start continues this session.`, 409)
        ts.state.status = 'stopped'; ts.state.reason = null
        message('system', 'Every run that required recovery has been recovered or ended; the session continues.')
        await save()
      }
      if (!['stopped'].includes(ts.state.status)) throw fail(`Supervisor is ${ts.state.status}`, 409)
      const model = (await models()).find(m=>m.id===options.model)
      if (!model) throw fail('Select a verified supervisor model')
      if (model.verification?.status !== 'verified') throw fail('Runtime access has not been verified for this model. Verify its roster entry before starting.')
      // `account` belongs here: an entry whose account changes is a different
      // person's login, and resuming the previous native session under it would
      // continue one person's conversation as another.
      const changingModel = ts.state.session && ['id', 'model', 'harness', 'profile', 'endpointRef', 'credentialRef', 'account'].some(key => (model[key] ?? null) !== (ts.state.model[key] ?? null))
      // A focus, not a universe. Naming projects says what to attend to first;
      // it never decides what exists.
      const focus = options.focus ?? options.projects ?? []
      if (!Array.isArray(focus) || focus.some(p=>typeof p!=='string')) throw fail('Focus must be a list of project ids')
      const onPanel = (await tools.projects()).map(p=>p.id ?? p.name)
      if (focus.some(p=>!onPanel.includes(p))) throw fail('Unknown project in focus')
      // No time limit. An activation is bounded by what it may spend and start,
      // not by a clock: a deadline shorter than the runs it owns cancelled a
      // healthy implementation mid-correction in the first live session. Owned
      // runs keep their own wall-clock budgets; Stop remains explicit.
      // Calls, run starts and starts per issue are session allowances: Start
      // resumes them, only New session opens fresh ones. A changed numeric cap
      // widens (or narrows) the allowance without touching what was used.
      const { minutes: _ignored, ...requested } = options.limits ?? {}
      const { minutes: _legacyMinutes, ...savedLimits } = ts.state.limits ?? {}
      const limits = { maxCalls: 2000, maxRuns: 200, maxConcurrent: 3, maxStartsPerIssue: 20, ...savedLimits, ...requested }
      for (const [key,max] of Object.entries({maxCalls:2000,maxRuns:200,maxConcurrent:10,maxStartsPerIssue:20})) {
        if (!Number.isSafeInteger(limits[key]) || limits[key]<1 || limits[key]>max) throw fail(`Invalid ${key} (1–${max})`)
      }
      for (const key of Object.keys(limits)) if (!['maxCalls','maxRuns','maxConcurrent','maxStartsPerIssue'].includes(key)) throw fail(`Unknown limit ${key}`)
      if (typeof options.message!=='string' || !options.message.trim() || options.message.length>32000) throw fail('Enter a mission (up to 32000 characters)')
      if (changingModel) {
        ts.state.sessionHistory ??= []
        ts.state.sessionHistory.push({model:ts.state.model.id,harness:ts.state.model.harness,account:ts.state.model.account??null,session:ts.state.session,endedAt:new Date().toISOString()})
        message('system', `Switched from ${ts.state.model.id} to ${model.id}. A new native session receives the recent conversation; the full chat remains saved.`)
        ts.state.session = null
      }
      ts.state.model = model; ts.state.focus = focus; ts.state.limits = limits; ts.state.allowArchive = options.allowArchive === true; ts.state.mission = options.message
      ts.activationReady = false
      ts.state.calls??=0;ts.state.activationStarts=0;ts.state.activationId=crypto.randomUUID();ts.state.previews={};ts.state.reason=null;ts.state.finishing=false;ts.state.status='active'
      // A consult that finished while the supervisor was stopped is still news: its result survives the new start.
      // So does an admitted review-rounds event (admitted once, never again), and what was said to it meanwhile and
      // is said only once: an operator's answer and a full verification's end.
      ts.state.queue = [{ type:'user',text:options.message }, ...(ts.state.queue ?? []).filter((e) => ['consult-result', 'review-rounds', 'operator-answer', 'verification-ended'].includes(e?.type))]
      // A new activation starts its readings over: what the first prompt carries is the baseline.
      delete ts.state.queueObserved; delete ts.state.readyQueueShown; delete ts.state.eligibleSince
      message('user',options.message)
      await fs.mkdir(path.join(dir,'workspace'),{recursive:true})
      const listed = await Promise.all((await tools.projects()).map(async ({id:project})=>[project,await tools.listIssues(project)]))
      ts.state.observedIssues = Object.fromEntries(listed.map(([project,issues])=>[project,JSON.stringify(issues.map(i=>({id:i.id,status:i.status,name:i.name})))]))
      // A start refused for something temporary is still wanted: offered again under this activation's campaign and limits,
      // never started for having been asked for. What a person settled or a later run answered meanwhile is dropped.
      const wanted = { ...ts.state.capacityOffered, ...ts.state.capacityRefused }
      ts.state.capacityRefused = Object.fromEntries(listed.flatMap(([project,issues])=>issues.filter(i=>!settled(i)).map(i=>[`${project}/${i.id}`,standing(wanted[`${project}/${i.id}`],i.latestRun)])).filter(([,kept])=>kept))
      delete ts.state.capacityOffered
      ts.controller = new AbortController(); ts.ownEnding = false; ts.activationReady = true; await save()
      // One poll queued or running at a time: a tick that finds one pending is skipped. Queued behind a slow poll
      // they used to pile up in the serial chain, and every operator action (chat, answer, stop) waited behind them all.
      ts.timer = clock.setInterval(()=>{if(pollPending)return;pollPending=true;serial(poll).catch(()=>{}).finally(()=>{pollPending=false})},pollMs);ts.timer.unref?.()
      if (ts.closing) ts.controller.abort()
      else kick()
      return view()
    }),
    /*
     * A side question: answered in a FORK of the supervisor's native session,
     * so the session it works from never sees it and no action can follow from
     * it. Allowed while it works (the copy knows the conversation up to its last
     * completed call) and while it is stopped, as long as a session exists. The
     * question and answer are kept in the chat, marked `side`, and left out of
     * the history a new session is seeded with. The call is on the ledger
     * (subject model-call, meta.side) but not a call of the supervisor's own:
     * it does not count against maxCalls.
     */
    ask: async (text) => {
      if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw fail('Enter a question (up to 32000 characters)')
      if (!ts.state.session?.id || !ts.state.model) throw fail('The supervisor has no session yet; start it first', 409)
      if (ts.asking) throw fail('The supervisor is still answering the previous question', 409)
      const invocationId = crypto.randomUUID()
      const session = ts.state.session, model = ts.state.model
      try { await ledger.reserve({ id: invocationId, subject: 'model-call', meta: { side: true } }) }
      catch (error) { throw fail(`The spending ledger could not record this call, so it was not made: ${error.message}`, 503) }
      message('user', text.trim(), { side: 'question', invocationId })
      const question = ts.chat.entries.at(-1)
      ts.asking = { questionId: question.id, invocationId }
      ts.forkMarks++; ts.state.ownUsageSession = null
      await save()
      const live = liveRecorder(invocationId)
      const started = Date.now()
      ;(async () => {
        let result = null, failure = null, reported = null, notStarted = false
        try {
          result = await adapter.invoke({ harness: model.harness, session, fork: true, model: model.model, effort: model.defaultEffort,
            profile: model.profile ?? 'default', endpointRef: model.endpointRef, credentialRef: model.credentialRef, account: model.account ?? null,
            cwd: path.join(dir, 'workspace'), ledgerDir: path.join(dir, 'ask-adapters'), instructions: INSTRUCTIONS,
            prompt: JSON.stringify({ event: { type: 'side-question', text: text.trim(),
              note: 'A side question from the operator, answered in a copy of your session. Answer in prose; no action will be executed from this reply and you will not remember it in your next turn. If the operator should instruct you, say what to send.' },
              status: ts.state.status, ownedRuns: ts.state.ownedRuns, openQuestions: openQuestions() }),
            meta: { invocationId }, supervisorOnly: true, hygiene: true, fence: runlessFence({ cwd: path.join(dir, 'workspace') }), observe: live.observe })
        } catch (error) {
          failure = classifyFailure(error)
          reported = error.payload?.total_cost_usd ?? null
          notStarted = error.kind === 'spawn-error' && error.started === false
        }
        await live.flush()
        ts.forkMarks++; ts.state.ownUsageSession = null
        // As for a main call: one that never started cost nothing, and a failure may still report what it cost.
        const spent = notStarted ? null : accountCall({ reported, usage: result?.usage, model, resumed: true, fork: true })
        await (notStarted
          ? ledger.release({ id: invocationId, reason: `the side question's runtime did not start: ${failure.message}` })
          : ledger.settle({ id: invocationId, costUsd: spent.costUsd, estimate: spent.estimate })
        ).catch(() => {})
        let answerText = result ? String(result.response ?? '') : null
        // A fork may still reply in the supervisor's JSON shape; show its message.
        if (answerText) { try { const parsed = parseSupervisorResponse(answerText); if (parsed.message) answerText = parsed.message } catch { /* prose */ } }
        message('assistant', failure ? `No answer: ${failure.class}: ${failure.message}` : answerText.trim() || '(empty answer)',
          { side: 'answer', replyTo: question.id, invocationId, usage: result?.usage ?? null, cost: spent?.cost ?? null, durationMs: Date.now() - started, ...(failure ? { failed: true } : {}) })
        ts.asking = null
        await save()
      })().catch((error) => { ts.asking = null; console.error('supervisor side question failed', error) })
      return view()
    },
    /** Operator answers a question the supervisor recorded with ask_operator. */
    answerQuestion: (id, { answer, actor } = {}) => serial(async () => {
      const q = (ts.state.questions ?? []).find((x) => x.id === id)
      if (!q) throw fail('No such supervisor question', 404)
      if (q.answer) throw fail('That question was already answered', 409)
      if (!isOpen(q)) throw fail(`That question was withdrawn: ${q.withdrawn.reason}`, 409)
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 32000) throw fail('Enter an answer')
      if (typeof actor !== 'string' || !actor.trim()) throw fail('Name who is answering')
      if (q.options && !q.options.includes(answer.trim())) throw fail(`The answer must be exactly one of: ${q.options.join(', ')}`, 422)
      q.answer = { text: answer.trim(), actor: actor.trim().slice(0, 120), at: new Date().toISOString() }
      message('user', `Answer to "${q.question}": ${q.answer.text}`, { questionId: q.id })
      ts.state.queue.push({ type: 'operator-answer', questionId: q.id, question: q.question, project: q.project, issueId: q.issueId, answer: q.answer.text, actor: q.answer.actor })
      await save(); emit({ type: 'question', questionId: q.id }); kick()
      return view()
    }),
    /** Older chat messages, a bounded page ending before index `before` (the reading's `chat.from`), each bounded as in the reading. */
    messages: ({ before, limit } = {}) => structuredClone(ts.chat.page({ before, limit })),
    /** One chat message whole, on request: what a bounded one left out. */
    message: (id) => {
      if (typeof id !== 'string' || !/^[A-Za-z0-9-]+$/.test(id)) throw fail('Invalid message id')
      const entry = ts.chat.entry(id)
      if (!entry) throw fail('No such message', 404)
      return structuredClone(entry)
    },
    /** Open questions, for Needs attention and the issue page. */
    questions: () => structuredClone(openQuestions()),
    /** One question of this session, answered or not (an alert's destination shows who answered it); null when not in it. */
    questionRecord: (id) => structuredClone((ts.state.questions ?? []).find((q) => q.id === id) ?? null),
    /** What a call was sent, read from beside the state (keepPrompt); null when it was not kept or has been pruned. */
    prompt: async (invocationId) => {
      if (typeof invocationId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(invocationId)) throw fail('Invalid invocation id')
      return { invocationId, prompt: await fs.readFile(promptFile(invocationId), 'utf8').catch(() => null) }
    },
    live: async (invocationId, query = {}) => {
      if (typeof invocationId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(invocationId)) throw fail('Invalid invocation id')
      const live = ts.state.pending?.invocationId === invocationId || ts.asking?.invocationId === invocationId
      // A plain `after` read is the full suffix; `limit`/`tail`/`before`/`entry` are bounded (store.readLiveView).
      const view = await readLiveView(liveFile(invocationId), query)
      if (!view) throw fail('No such entry', 404)
      if (view.legacy) return { invocationId, entries: view.entries, next: view.next, live }
      return { invocationId, ...view, live }
    },
    chat: (text) => serial(async () => {
      if (!['active','working'].includes(ts.state.status)) throw fail('Start the supervisor before sending a message',409)
      if (typeof text!=='string'||!text.trim()||text.length>32000)throw fail('Enter a message (up to 32000 characters)')
      message('user',text);ts.state.queue.push({type:'user',text});await save();kick();return view()
    }),
    stop: () => serial(() => thisStop()),
    finish: () => serial(finish),
    reconcileLaunch: (input) => serial(async () => {
      if (!['stopped', 'recovery-required'].includes(ts.state.status)) throw fail('Stop the supervisor before reconciling a launch', 409)
      return startGate.reconcile(input)
    }),
    retryLaunch: (input) => serial(async () => {
      if (!['stopped', 'recovery-required'].includes(ts.state.status)) throw fail('Stop the supervisor before authorizing a retry', 409)
      return startGate.retry(input)
    }),
    /*
     * New session: a new conversation with fresh session allowances.
     *
     * The session limits — model calls, run starts, starts per issue and the
     * failed-launch guards — begin again, because that is what the button
     * promises and an operator pressing it is a decision, not a leak: the model
     * has no reset action of its own. Money is bounded by the spending windows,
     * which live in the ledger beside this file and are untouched here.
     *
     * What is retained is ownership of anything whose state is still open — a
     * live run, a paused one waiting on an answer, an unreconciled reservation —
     * so a fresh session cannot orphan a run. Settled work is not: a run that
     * finished days ago is history, not a responsibility, and stays in the
     * archived state file and in `history`, the accounting that never gates.
     *
     * Refused while live so a pending start cannot lose its reservation.
     */
    reset: () => serial(async () => {
      if (ts.closing) throw fail('Supervisor service is shutting down', 409)
      if (!['stopped', 'recovery-required'].includes(ts.state.status)) throw fail(`Stop the supervisor before starting a fresh session (it is ${ts.state.status})`, 409)
      if (ts.asking) throw fail('A side question is still being answered; wait for it before starting a fresh session', 409)
      clock.clearInterval(ts.timer)
      const archivedAt = new Date().toISOString()
      // A review-rounds claim is settled against this chat before it is archived.
      resolveReviewWakes()
      const archive = path.join(dir, `state.${archivedAt.replace(/[:.]/g, '-')}.json`)
      const previous = { session: ts.state.session, messages: ts.chat.total, pending: ts.state.pending ?? null, ownedRuns: ts.state.ownedRuns.length, costUsd: ts.state.costUsd, cost: costReading() }
      // The archive keeps its format: the whole previous chat inline, as `messages`.
      await writeAtomic(archive, JSON.stringify({ ...ts.state, messages: ts.chat.entries }, null, 2))
      const { model, focus, campaign, deferred, limits, allowArchive, mission, launches: allLaunches, ownedRuns: allOwned, startBudgetVersion, startLimitMigration } = ts.state
      // Session allowances end with the session. What was used is added to the
      // history, which is accounting: it is shown, never enforced.
      const history = accumulateHistory(ts.state.history, ts.state)
      // Still the supervisor's business: anything running, anything waiting for
      // an answer, anything whose outcome nobody has established.
      const ownedRuns = allOwned.filter((r) => OPEN_RUN.includes(r.status) || !r.status)
      const launches = allLaunches.filter((a) => a.status !== 'finished')
      const retired = { runs: allOwned.length - ownedRuns.length, launches: allLaunches.length - launches.length }
      // The new conversation gets a file of its own: until the state naming it is saved, the old state still names the old one.
      const previousChat = ts.chat
      ts.chat = createChat({ dir, file: `chat-${archivedAt.replace(/[:.]/g, '-')}.jsonl` })
      ts.state = { status: 'stopped', session: null, model, focus, campaign, deferred, limits, allowArchive, mission, chatFile: ts.chat.file, queue: (ts.state.queue ?? []).filter((e) => e?.type === 'review-rounds'), ownedRuns, previews: {}, calls: 0, activationStarts: 0, starts: 0, startsByIssue: {}, launches, failedLaunches: {}, history, startBudgetVersion, startLimitMigration, costUsd: 0, unknownCostCalls: 0,
        reset: { at: archivedAt, archive: path.basename(archive), previous, retired } }
      message('system', `Fresh session. The previous conversation (${previous.messages} messages${previous.pending ? ', one unreconciled operation' : ''}) is archived as ${path.basename(archive)}.` +
        (retired.runs ? ` ${retired.runs} settled run${retired.runs === 1 ? '' : 's'} moved into that archive; ${ownedRuns.length === 0 ? 'nothing is still open' : `${ownedRuns.length} still open`}.` : '') +
        ` Model calls, run starts, starts per issue and failed-launch guards begin again from zero; ${spending.active ? 'the daily and monthly spending windows continue, because they describe calendar spending' : 'no spending policy is configured, so the session limits are the only bound'}. The next Start opens a new native session.`)
      await save()
      if (previousChat.file !== ts.chat.file) await fs.rm(path.join(dir, previousChat.file), { force: true })
      return view()
    }),
    /** Once nothing is queued, polled or being decided: what a test with its own clock waits for between two ticks. */
    settled: async () => { do { await chain; await ts.task } while (ts.task || pollPending) },
    /** Once the handoff record's own reading is done, if one is under way: it goes on beside a model call, which `settled` waits for. */
    watched: async () => { await ts.watching },
    shutdown: () => {
      ts.closing = true; clearInterval(settler); clearInterval(questionCheck); if (watcher) clock.clearInterval(watcher)
      return serial(async () => {
        await thisStop({ service: true })
        // Status changes before the final save finishes. Shutdown must also
        // drain a task that has already set stopped/recovery-required.
        if (ts.task) await ts.task
        // An admission still reading its run decides nothing after `closing`; its earlier writes are drained below.
        // Bounded: one that outlasts it can change nothing (it re-checks `closing` after its read).
        await Promise.race([Promise.allSettled([...admissions]), new Promise((resolve) => setTimeout(resolve, 15_000).unref())])
        await ts.writes
        return view()
      })
    }
  }
  async function thisStop ({ service = false } = {}) {
    if (!['active','working','stopping'].includes(ts.state.status)) return view()
    ts.ownEnding = false
    ts.serviceEnding = service
    ts.controller?.abort();ts.state.status='stopping';await save()
    if (ts.task) await ts.task
    else await settleStop()
    return view()
  }
}
