// Server routes: the top-level supervisor (state, chat, questions, launches), the full verification, and the
// Needs attention list.
import { IssueError } from '../issues.js'
import * as issues from '../issues.js'
import { attentionItems } from '../attention.mjs'
import { cycleOutput } from '../verification-output.mjs'
import { parseLiveQuery as liveQuery } from '../runtime/store.mjs'

export function supervisorRoutes (ctx) {
  // Every agent currently invoked, anywhere. Behind the same token as the rest:
  // role, model and step names describe what is being done to a project's code.
  ctx.app.get('/api/supervisor', ctx.route(async (_req, res) => res.json(ctx.topSupervisor.get())))

  ctx.app.get('/api/supervisor/status', ctx.route(async (_req, res) => res.json(ctx.topSupervisor.status())))

  ctx.app.get('/api/supervisor/models', ctx.route(async (_req, res) => res.json(await ctx.topSupervisor.models())))

  ctx.app.post('/api/supervisor/start', ctx.route(async (req, res) => res.status(201).json(await ctx.topSupervisor.start(req.body ?? {}))))

  ctx.app.post('/api/supervisor/campaign', ctx.route(async (req, res) => res.json(await ctx.topSupervisor.setCampaign({ campaign: req.body?.campaign, actor: req.body?.actor }))))

  ctx.app.post('/api/supervisor/launches/reconcile', ctx.route(async (req, res) => res.json(await ctx.topSupervisor.reconcileLaunch(req.body ?? {}))))

  ctx.app.post('/api/supervisor/launches/retry', ctx.route(async (req, res) => res.json(await ctx.topSupervisor.retryLaunch(req.body ?? {}))))

  // A side question, answered in a fork of the supervisor's session (202; the
  // answer arrives in the chat). Its questions to the operator, and their answers.
  ctx.app.post('/api/supervisor/ask', ctx.route(async (req, res) => res.status(202).json(await ctx.topSupervisor.ask(req.body?.text))))

  // What one of the supervisor's calls was sent: kept beside its state, not in it (top-supervisor.mjs keepPrompt).
  ctx.app.get('/api/supervisor/prompts/:invocationId', ctx.route(async (req, res) => res.json(await ctx.topSupervisor.prompt(req.params.invocationId))))

  ctx.app.get('/api/supervisor/live/:invocationId', ctx.route(async (req, res) => {
    res.json(await ctx.topSupervisor.live(req.params.invocationId, liveQuery(req.query)))
  }))

  ctx.app.get('/api/supervisor/questions', ctx.route(async (_req, res) => res.json(ctx.topSupervisor.questions())))

  ctx.app.post('/api/supervisor/questions/:id/answer', ctx.route(async (req, res) => res.json(await ctx.topSupervisor.answerQuestion(req.params.id, req.body ?? {}))))

  // The chat beside the state (supervisor-chat.mjs): GET /api/supervisor carries only its newest messages, bounded.
  // Older ones a page at a time, ending before index `before`; one message whole only when asked for.
  ctx.app.get('/api/supervisor/messages', ctx.route(async (req, res) => {
    const number = (v) => (v === undefined ? undefined : Number(v))
    res.json(ctx.topSupervisor.messages({ before: number(req.query.before), limit: number(req.query.limit) }))
  }))

  ctx.app.get('/api/supervisor/messages/:id', ctx.route(async (req, res) => res.json(ctx.topSupervisor.message(req.params.id))))

  ctx.app.post('/api/supervisor/messages', ctx.route(async (req, res) => res.status(202).json(await ctx.topSupervisor.chat(req.body?.text))))

  ctx.app.post('/api/supervisor/stop', ctx.route(async (_req, res) => {
    const stopping = ctx.topSupervisor.stop()
    stopping.catch(error => console.error('Supervisor stop:', error.message))
    res.status(202).json(ctx.topSupervisor.get())
  }))

  /* An archived issue packed out of the folder has no runs to act on or read
     until it is restored; its results are on the issue itself. */
  async function unpackedIssue (project, id) {
    // A full verification run home holds runs too (issues.getRunHolder); it is never an issue.
    const issue = await issues.getRunHolder(project, id)
    if (issue.packed) throw new IssueError('This issue is archived and packed. Restore it to see or act on its runs.', 409)
    return issue
  }

  // The full verification (server/full-verification.mjs): the latest cycle and
  // "Full verification now", which starts the Full verification playbook run (full-verification-run.mjs startEntrance).
  ctx.app.get('/api/verification/latest', ctx.route(async (_req, res) => res.json(await ctx.fullVerification.latest())))

  // What the latest cycle's drives print (verification-output.mjs): an entry's commands, and one command's text from
  // a byte offset on, for the Full verification page's terminal. Read-only; the entry comes from the cycle record.
  ctx.app.get('/api/verification/output', ctx.route(async (req, res) => {
    const { project, command } = req.query
    if (typeof project !== 'string' || !project) throw Object.assign(new Error('project is required'), { status: 400 })
    const after = req.query.after === undefined ? 0 : Number(req.query.after)
    if (!Number.isInteger(after) || after < 0) throw Object.assign(new Error('after is a byte offset'), { status: 400 })
    // `cycle` names one cycle (a Full verification run's view); without it, the latest as before.
    const wanted = typeof req.query.cycle === 'string' && req.query.cycle ? req.query.cycle : null
    const cycle = wanted ? await ctx.fullVerification.recordOf(wanted) : (await ctx.fullVerification.latest()).cycle
    if (wanted && !cycle) throw Object.assign(new Error(`no full verification cycle ${wanted}`), { status: 404 })
    res.json(await cycleOutput({ cycle, project, command: typeof command === 'string' && command ? command : null, after }))
  }))

  // The run is held in the day's cycle home; its cycle starts once the run has read its preview, so the answer names the
  // run ({run: {project, issueId, runId}, status}), and the cycle is the one whose record names that run.
  ctx.app.post('/api/verification/start', ctx.route(async (req, res) => {
    const started = await ctx.cycleRuns.startEntrance({ trigger: 'hand', by: req.actor ?? ((typeof req.body?.actor === 'string' && req.body.actor.trim()) || 'operator') })
    res.status(202).json(started)
  }))

  const readAttention = () => attentionItems({ listProjects: issues.listProjects, listIssues: issues.listIssues, getTopSupervisor: () => ctx.topSupervisor, getReminder: async () => ctx.fullVerification?.reminder() ?? null })

  ctx.app.get('/api/attention', ctx.route(async (_req, res) => {
    const { items } = await readAttention()
    res.json(items)
  }))

  return { unpackedIssue, readAttention }
}
