// Additional interactions on the same isolated Chromium stage as the layout sweep.
// All writes are intercepted. No real quota, decisions or project actions.
export async function panelInteractions (t, browser, stage) {
  const context = await browser.newContext({
    viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true,
    timezoneId: 'Europe/Budapest', reducedMotion: 'reduce', colorScheme: 'dark', serviceWorkers: 'block'
  })
  const pg = await context.newPage()
  const problems = []
  pg.on('pageerror', e => problems.push(e.message))
  pg.on('console', m => { if (m.type() === 'error') problems.push(m.text()) })
  await pg.addInitScript(token => sessionStorage.setItem('devpanel.token', token), stage.token)
  const go = path => pg.goto(stage.origin + path, { waitUntil: 'domcontentloaded' })
  const button = name => pg.getByRole('button', { name, exact: true })
  const fits = locator => locator.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.left >= -1 && rect.right <= document.documentElement.clientWidth + 1 &&
      el.scrollWidth <= el.clientWidth + 1
  })
  const focused = locator => locator.evaluate(el => el === document.activeElement)
  async function dismissDialog (trigger, title) {
    await trigger.focus()
    await pg.keyboard.press('Enter')
    const dialog = pg.getByRole('dialog', { name: title })
    await dialog.waitFor()
    await pg.waitForFunction(() => document.activeElement.closest('[role=dialog]'))
    await pg.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    // The trigger is restored after the leave transition finishes.
    await pg.waitForFunction(el => el === document.activeElement, await trigger.elementHandle(), { timeout: 3500 })
    t.ok('Escape returns focus to ' + await trigger.innerText(), await focused(trigger))
  }
  const writes = []
  const answer = 'A long answer that must fit on a phone even at the smallest supported width'
  const question = { id: 'q1', question: 'Choose a plan', options: [answer, 'Wait'], at: '2026-03-20T08:03:00Z' }
  let fresh = question
  const project = stage.project
  const verification = {
    active: false, cycle: {
      id: 'fixture-cycle', state: 'ended', verdict: 'red',
      projects: [{ project, stage: 'test', state: 'settled', verdict: 'red', durationMs: 3120 }],
      outcome: { issues: [{ project, issueId: 'opened-issue' }] }
    }
  }
  let checks = 0
  let releaseArchive
  const archive = new Promise(resolve => { releaseArchive = resolve })
  const time = '2026-01-15T10:00:00Z'
  const models = ['first', 'second'].map(id => ({
    id, harness: 'fixture', state: 'available', verification: 'verified', record: null
  }))
  const roster = { models, checkedAt: time, decisionProviders: [], exhausted: 0 }
  const action = 'Read the status of the entire project including the most recent changes'
  await pg.route('**/api/**', async route => {
    const req = route.request()
    const { pathname, searchParams } = new URL(req.url())
    const reply = json => route.fulfill({ json })
    if (req.method() !== 'GET') {
      writes.push([pathname, req.postDataJSON()])
      return reply({})
    }
    if (pathname === '/api/availability') return reply(roster)
    if (pathname === '/api/attention') return reply([{
      questionId: question.id, kind: 'supervisor-question', project, since: question.at, headline: question.question,
      brief: { question: 'Which plan?', options: [{ label: 'Translated choice', consequence: 'More work' }] },
      options: question.options
    }])
    if (pathname === '/api/supervisor/questions') return reply([fresh])
    if (pathname === '/api/supervisor') return reply({
      status: 'stopped', session: { id: 'existing' }, model: { id: 'first' }, calls: 1, starts: 0,
      ownedRuns: [], messages: [{ id: 'm1', role: 'user', text: 'Keep an eye on the queue', at: time }],
      questions: Array.from({ length: 5 }, (_, i) => ({ ...question, id: 'q' + (i + 1) }))
    })
    if (pathname === '/api/verification/latest') {
      checks++
      return reply(verification)
    }
    if (pathname === `/api/projects/${project}/actions`) return reply({ actions: [{ id: 'status', label: action }] })
    if (pathname === `/api/projects/${project}/issues`) {
      if (searchParams.has('archived')) {
        await archive
        return reply([{ id: 'old', name: 'Archived work', project, hasMetadata: true }])
      }
      return reply([{ id: 'parent', name: 'Parent task', project, hasMetadata: true },
        { id: 'child', name: 'Nested work', project, hasMetadata: true, family: { parent: { project, id: 'parent' } } }])
    }
    return route.continue()
  })

  try {
    t.section('8d. holds use local wall time, including a skipped and a repeated hour')
    await pg.clock.setFixedTime(new Date(time))
    await go('/models')
    const filter = pg.locator('.models__filter input')
    await filter.fill('second')
    const hold = button('Hold…')
    await hold.waitFor()
    t.ok('the matching model and hold are in reach on a narrow phone', await fits(hold) && await pg.locator('.models__id').count() === 1)
    await button('Reload').click()
    await pg.waitForFunction(() => !document.querySelector('.models__tools .v-btn--loading'))
    t.eq('filtering and reloading do not start a measurement', writes, [])
    await dismissDialog(hold, 'Hold second')
    const dialog = pg.getByRole('dialog')
    const until = dialog.locator('input[type=datetime-local]')
    for (const [season, current, expected, iso] of [
      ['winter', time, '2026-01-15T12:00', '2026-01-15T11:00:00.000Z'],
      ['summer', '2026-07-14T10:00:00Z', '2026-07-14T13:00', '2026-07-14T11:00:00.000Z'],
      ['spring transition', '2026-03-29T00:12:00Z', '2026-03-29T03:12', '2026-03-29T01:12:00.000Z'],
      ['autumn transition', '2026-10-25T00:20:00Z', '2026-10-25T02:20', '2026-10-25T01:20:00.000Z']
    ]) {
      await pg.clock.setFixedTime(new Date(current))
      await hold.click()
      t.eq(season + ' shows the local end time', await until.inputValue(), expected)
      await dialog.getByLabel('Your name', { exact: true }).fill('tester')
      if (season === 'spring transition') {
        const before = writes.length
        for (const bad of ['', '2026-03-29T00:45', '2026-03-29T02:30']) {
          await until.fill(bad)
          await button('Record hold').click()
          await dialog.getByText('Choose a valid local time in the future.').waitFor()
        }
        t.eq('empty, past and nonexistent times are refused inside the dialog', writes.length, before)
        await until.fill('2026-03-29T03:12')
      }
      await button('Record hold').click()
      await dialog.waitFor({ state: 'hidden' })
      t.eq(season + ' sends exactly one hour ahead for the selected model', writes.at(-1), [
        '/api/availability/second', { until: iso, reason: '', actor: 'tester' }
      ])
    }
    t.eq('there was exactly one write for each valid hold', writes.length, 4)
    writes.length = 0

    // A frozen Date.now() prevents Vue from distinguishing a bubbled event
    // from a handler installed by that event. Restore the clock for navigation.
    await pg.clock.setSystemTime(new Date())
    t.section('8e. dashboard questions and verification are actionable on a phone')
    await go('/')
    const result = pg.locator('.fv__row')
    await result.waitFor()
    const label = await result.innerText()
    t.ok('a settled drive without status shows its verdict and duration', label.includes('red') && label.includes('00:00:03') && !label.includes('undefined'), label)
    t.eq('an opened issue links to its project', await pg.locator('.fv__outcome a').getAttribute('href'), `/projects/${project}/opened-issue`)
    await dismissDialog(button('Full verification now'), 'Full verification now')
    const skip = pg.getByRole('link', { name: 'Skip to content' })
    await skip.press('Enter')
    t.ok('keyboard users can go straight to the content', await focused(pg.getByRole('main')))
    const nav = button('Show navigation')
    await nav.press('Enter')
    const close = button('Close navigation')
    await close.waitFor()
    t.ok('opening the mobile drawer moves focus into it', await focused(close))
    await pg.keyboard.press('Tab')
    t.ok('Tab reaches Dashboard', await focused(pg.locator('#navigation a[href="/"]')))
    await pg.keyboard.press('Escape')
    await nav.waitFor()
    t.ok('Escape closes navigation and returns to its toggle', await focused(nav))
    const previous = checks
    await button('Reload overview').click()
    await pg.waitForFunction(() => !document.querySelector('.dash__tools .v-btn--loading'))
    t.ok('overview refresh includes verification', checks > previous)
    await pg.locator('.item__question > summary').click()
    t.eq('closed questions do not offer translated choices as inactive buttons', await button('Translated choice').count(), 0)
    t.ok('the original, selectable label wraps without clipping', await fits(button(answer)))
    const actor = pg.locator('.squestion__actor input')
    await actor.fill('tester')
    fresh = { ...question, question: 'A new question' }
    await button(answer).click()
    await pg.locator('.squestion__error').waitFor()
    t.eq('a changed question is not answered', writes, [])
    fresh = { ...question, options: ['A replacement'] }
    await Promise.all([pg.waitForResponse(r => r.url().endsWith('/api/supervisor/questions')), button(answer).click()])
    await pg.waitForFunction(() => !document.querySelector('.squestion .v-btn--loading'))
    t.eq('changed options are also revalidated', writes, [])
    fresh = question
    await Promise.all([pg.waitForResponse(r => r.url().endsWith('/q1/answer')), button(answer).click()])
    t.eq('the attention headline matches the supervisor question and sends once', writes, [
      ['/api/supervisor/questions/q1/answer', { answer, actor: 'tester' }]
    ])
    await button('Switch to light theme').click()
    await button('Switch to dark theme').waitFor()

    t.section('8f. project navigation with real action labels and a delayed archive response')
    await go('/projects/' + project)
    await pg.locator('.issues__name').first().waitFor()
    t.ok('the theme selection survives navigation', await button('Switch to dark theme').isVisible())
    t.ok('a long project action and New issue both fit', await fits(button(action)) && await fits(button('New issue')))
    await dismissDialog(button('New issue'), /^New issue in /)
    await button('Hide the issues that came out of this one').click()
    const search = pg.locator('.issues__filter input')
    await search.fill('nested')
    const child = pg.getByRole('link', { name: 'Nested work', exact: true })
    t.eq('search finds a collapsed child and offers a keyboard link', await child.getAttribute('href'), `/projects/${project}/child`)
    await search.fill('')
    t.eq('clearing search restores collapsed branches', await child.count(), 0)
    await Promise.all([
      pg.waitForRequest(r => r.url().endsWith('/issues?archived=true')),
      pg.getByRole('tab', { name: 'Archived issues' }).click()
    ])
    t.eq('no active rows or delete affordances while the archive loads',
      await pg.locator('.issues__name, button[aria-label^="Delete "]').count(), 0)
    releaseArchive()
    await button('Delete Archived work').waitFor()
    t.ok('delete belongs to the archive response', await button('Delete Archived work').isVisible())
    t.section('8g. open questions leave room for the conversation and composer')
    await go('/supervisor')
    const questions = pg.locator('.questions')
    await questions.waitFor()
    t.eq('ordinary navigation leaves the question list folded', await questions.evaluate(el => el.open), false)
    const chat = await pg.locator('.chat-scroll').boundingBox()
    const composer = await pg.locator('.composer').boundingBox()
    t.ok('history and composer share the visible screen', chat.height >= 160 && composer.y + composer.height <= 845, JSON.stringify({ chat, composer }))
    await go('/supervisor?question=q3')
    const target = pg.locator('[data-question-id="q3"].alert-focus')
    await target.waitFor()
    t.ok('an alert opens the questions and puts the named one first',
      await questions.evaluate(el => el.open && el.querySelector('[data-question-id]')?.dataset.questionId === 'q3'))
    const draft = pg.locator('.composer textarea').first()
    const lines = 'A long draft\nwith a lead-in,\nnotes\nand a closing line.'
    const lastChoice = questions.getByRole('button', { name: 'Wait', exact: true }).last()
    for (const [width, height] of [[320, 568], [812, 375]]) {
      await pg.setViewportSize({ width, height })
      await draft.fill(lines)
      await lastChoice.click({ trial: true, timeout: 5000 })
      const reachable = await lastChoice.evaluate(el => {
        const r = el.getBoundingClientRect()
        const composer = document.querySelector('.composer').getBoundingClientRect()
        const x = r.x + r.width / 2
        return [r.top + 3, r.bottom - 3].every(y => el.contains(document.elementFromPoint(x, y))) &&
          composer.bottom + window.scrollY <= window.innerHeight + 1
      })
      t.ok(width + ': a multiline draft leaves room for the last answer and send buttons', reachable && await draft.inputValue() === lines)
    }
    t.eq('no render or fetch errors', problems, [])
  } finally {
    releaseArchive()
    await context.close()
  }
}
