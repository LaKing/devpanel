import fs from 'node:fs/promises'
import path from 'node:path'
import { resumeRequirement, resumeStrategy } from '../server/runtime/resume-strategy.mjs'
import { startStage } from './browser/stage.mjs'
import { launchChromium, browserRequired } from './browser/chromium.mjs'
import { blocking } from './fakes/fixture.mjs'

export const name = 'Stalled reviews require a change of approach and a test at Resume'

const phase = 'implement-review'
const record = weights => ({
  status: 'blocked', blockedReason: 'rounds-exhausted', phase: { id: phase },
  reviewRounds: weights.map((n, round) => ({ window: -1, phase, round, blocking: Array.from({ length: n }, () => ({})) }))
})

export default async function (t) {
  t.section('a recorded plateau survives a restart and does not span phases or work windows')
  const history = [14, 10, 6, 7, 7, 9, 8, 10, 8]
  for (const n of [5, 6, 7, 8, 9]) {
    const req = resumeRequirement(record(history.slice(0, n)))
    t.eq('legacy stop after round ' + n, [req?.best, req?.round], [6, n - 1])
  }
  t.eq('a genuine reduction needs no explanation', resumeRequirement(record([3, 5, 2])), null)
  t.eq('a short loop has no trend yet', resumeRequirement(record([2, 2])), null)
  t.eq('a manual pause is unaffected', resumeRequirement({ ...record(history), status: 'paused', blockedReason: null }), null)
  const split = record([6, 5, 4, 5])
  split.reviewRounds[0].phase = 'plan-review'
  split.reviewRounds[1].window = 7
  t.eq('another phase and window do not count', resumeRequirement(split), null)
  const resumed = record([5, 3, 2])
  resumed.reviewRounds[2].checksFailed = true
  t.eq('a failed check counts once', resumeRequirement(resumed)?.weights, [5, 3, 3])
  const reopened = { ...record([3, 2, 1]), extensionDenied: { phase, round: 2, reopened: ['A'] } }
  t.eq('a returning blocker still needs a plan', resumeRequirement(reopened)?.reopened, ['A'])
  for (const bad of [null, {}, { change: 'a', test: true }, { change: {}, test: 'a' }, { change: 'x', test: 'x ' }, { change: 'x', test: 'y'.repeat(2001) }]) {
    let code
    try { resumeStrategy(resumeRequirement(reopened), bad) } catch (e) { code = e.code }
    t.eq('invalid strategy is refused', code, 'RESUME_STRATEGY_REQUIRED')
  }

  t.section('no HTTP caller may buy a stalled round with a budget increase alone')
  const stage = await startStage({ chromium: true, control: { script: { implReviews: [[blocking('F1')]] } } })
  try {
    const issue = await stage.createIssue('Stop after repeated review findings')
    const route = '/api/projects/' + stage.project + '/issues/' + issue.id + '/runs'
    const post = (url, body) => stage.request(url, { method: 'POST', body: JSON.stringify(body) })
    const start = await post(route, { playbook: 'implementation' })
    if (start.status !== 201) throw Error(JSON.stringify(start))
    const { runId } = start.body
    const wait = async status => {
      const until = Date.now() + 60000
      let value
      while (Date.now() < until) {
        value = await stage.run(issue.id, runId)
        if (value?.status === status && !await fs.access(path.join(stage.issuesDir, stage.project, issue.id, '.run.lock')).then(() => true, () => false)) return value
        if (['failed', 'blocked', 'completed'].includes(value?.status) && value.status !== status) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw Error(JSON.stringify([status, value?.status, value?.blockedReason, value?.failure]))
    }
    const before = await wait('blocked')
    t.eq('the browser can read the requirement', [before.blockedReason, before.resumeRequirement?.phase], ['rounds-exhausted', phase])
    await stage.restart()
    const url = route + '/' + runId + '/resume'
    for (const strategy of [undefined, { change: 'a', test: '  ' }, { change: '', test: 'a' }]) {
      const refusal = await post(url, { actor: 'casey', budgets: { wallClockMinutes: 10080 }, acceptShortWallClock: true, strategy })
      t.eq('server requires both inputs', [refusal.status, refusal.body?.code], [422, 'RESUME_STRATEGY_REQUIRED'])
    }
    const still = await stage.run(issue.id, runId)
    t.eq('no history, budget or turn changed', [still.resumeHistory, still.budgets.limits, still.timeline.length], [before.resumeHistory, before.budgets.limits, before.timeline.length])
    await stage.setControl({ delayMs: 0 })
    const change = 'Follow the old graph on deletion'
    const test = 'Deleted provider selects the consumer'
    const chrome = await launchChromium()
    if (chrome.ok) {
      const context = await chrome.browser.newContext({ viewport: { width: 390, height: 844 } })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(15000)
        await page.goto(stage.origin)
        await page.evaluate(token => sessionStorage.setItem('devpanel.token', token), stage.token)
        await page.goto(stage.origin + '/projects/' + stage.project + '/' + issue.id)
        await page.getByRole('button', { name: 'Resume run', exact: true }).click()
        const submit = page.getByRole('button', { name: 'Resume saved run', exact: true })
        t.ok('submit disabled until both fields are filled', await submit.isDisabled())
        await page.getByRole('textbox', { name: 'What will change this round?' }).fill(change)
        t.ok('a change alone is insufficient', await submit.isDisabled())
        await page.getByRole('textbox', { name: 'Which test will show progress?' }).fill(test)
        t.ok('both fields enable the action', await submit.isEnabled())
        const reply = page.waitForResponse(r => r.url().endsWith('/resume') && r.request().method() === 'POST')
        await submit.click()
        t.eq('the browser submitted a valid strategy', (await reply).status(), 202)
      } finally { await context.close() }
    } else {
      if (browserRequired) t.ok('browser available', false, chrome.reason)
      else t.skip('resume strategy browser', chrome.reason)
      t.eq('API accepts a concrete plan', (await post(url, { actor: 'casey', strategy: { change, test } })).status, 202)
    }
    const done = await wait('completed')
    const entry = done.resumeHistory.at(-1)
    t.eq('history records the justification', [entry.strategy.change, entry.strategy.test, entry.origin], [change, test, 'panel'])
    const event = done.events.findLast(e => e.type === 'operator-resumed')
    t.eq('journal and history agree', [event.actor, event.strategy], [entry.actor, entry.strategy])
    const prompts = done.timeline.filter(s => s.phase === phase && s.round === entry.strategy.targetRound)
    t.ok('coordinator, author and reviewer all receive the answers', prompts.length >= 3 && prompts.every(s => s.prompt.rendered.includes(change) && s.prompt.rendered.includes(test)))
    t.ok('the next phase does not inherit the plan', done.timeline.filter(s => s.phase !== phase).every(s => !s.prompt.rendered.includes(change)))
  } finally { await stage.stop() }
}
