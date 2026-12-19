// Count actual scrolling surfaces, including panes whose scrollbar was hidden
// with CSS. Only an explicitly opened dialog can take over from the document.
function scrollSurfaces () {
  const scrollers = Array.from(document.querySelectorAll('html, .issue, .issue *, .verify__run, .verify__run *')).filter(el =>
    el.clientHeight && el.scrollHeight > el.clientHeight + 1 &&
    ['auto', 'scroll'].includes(getComputedStyle(el).overflowY))
  return scrollers.map(el => el === document.scrollingElement ? 'page' : el.classList[0] || el.tagName)
}

export async function stepReader (t, desktop, phone, url, recorded) {
  t.section('8a.1. reading completed steps with long prompts, replies and findings')
  const rows = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`)
  const patch = [
    'diff --git a/view.js b/view.js', '--- a/view.js', '+++ b/view.js', '@@ -1 +1,3 @@',
    '-  const old = true', '+  const title = "Árvíztűrő"', '+  // <img src=x> [link](https://example.test)', '+    // ' + 'x'.repeat(320), ''
  ].join('\n')
  const prompt = ['- Check this', '### revision.diff\n' + patch, '### checks.latest\n{"ok":true}', '```js\n  const n = 1\n```', ...rows].join('\n\n')
  const timeline = recorded.timeline.map(turn => ({
    ...turn,
    prompt: { ...turn.prompt, rendered: prompt, appended: rows.map(reason => ({ reason })) },
    output: { valid: true, value: { notes: rows.join('\n'), rows } },
    findings: rows.map(id => ({ id, severity: 'major', description: 'Check the reported location' }))
  }))
  const runUrl = '**/runs/' + recorded.runId
  const verificationUrl = '**/api/verification/latest'
  const [, , project, issueId] = new URL(url).pathname.split('/')
  const cycle = { id: 'step-preview', state: 'running', projects: [{ project, issueId, runId: recorded.runId, stage: 'test' }] }
  const serveCycle = route => route.fulfill({ json: { cycle, active: true } })
  const responseUrl = '**/steps/*/response'
  const logUrl = '**/runs/' + recorded.runId + '/live/*'
  const logText = rows.join('\n') + '\n<img src=x>\n' + 'x'.repeat(500) + '\nLog end\n'
  let running = null
  let completed = null
  let responseReads = 0
  const serveLog = route => {
    if (running) {
      const query = new URL(route.request().url()).searchParams
      const older = query.has('before')
      const entry = older ? { seq: 1, kind: 'stdout', text: logText } : { seq: 2, kind: 'stdout', text: 'Working on this step\n' }
      return route.fulfill({ json: { entries: query.has('after') ? [] : [entry], earlier: !older, next: entry.seq } })
    }
    const earlier = new URL(route.request().url()).searchParams.has('before')
    const entry = earlier ? { seq: 1, kind: 'stdout', text: 'Older line\n' } : { seq: 2, kind: 'stdout', text: logText }
    return route.fulfill({ json: { entries: [entry], earlier: !earlier, next: entry.seq } })
  }
  const serveRun = route => route.fulfill({ json: running ?? completed ?? { ...recorded, timeline } })
  const serveReply = route => {
    responseReads++
    return route.fulfill({ contentType: 'text/plain', body: rows.join('\n\n') })
  }
  for (const [pg, width, height] of [[desktop, 1280, 800], [phone, 320, 700]]) {
    const saved = await pg.evaluate(() => localStorage.getItem('devpanel.issue.hidden'))
    await pg.route(runUrl, serveRun)
    await pg.route(responseUrl, serveReply)
    await pg.route(logUrl, serveLog)
    try {
      await pg.setViewportSize({ width, height })
      await pg.goto(url)
      const pageOnly = async where => {
        t.eq(`only the page scrolls in ${where} at ${width}px`, await pg.evaluate(scrollSurfaces), ['page'])
        t.ok(`the complete run fits the card in ${where} at ${width}px`, await pg.evaluate(() => {
          const card = document.querySelector('.runcard')
          return card.scrollHeight <= card.clientHeight + 1 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 &&
            getComputedStyle(document.scrollingElement).scrollbarWidth !== 'none'
        }))
      }
      const settle = () => pg.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const endInView = locator => locator.evaluate(el => {
        el.scrollIntoView({ block: 'end', inline: 'nearest' })
        const b = el.getBoundingClientRect()
        return b.bottom <= innerHeight + 1 && b.bottom > 68 && el.scrollTop === 0 &&
          el.contains(document.elementFromPoint(b.x + b.width / 2, b.bottom - 6))
      })
      await pg.locator('.workspace .summary').waitFor({ timeout: 8000 })
      const steps = pg.locator('.workspace__timeline')
      const turns = steps.locator('button.turn')
      await pageOnly('the run overview')
      t.ok(`the last step is reachable at ${width}px`, await endInView(turns.last()))
      await turns.last().click()
      const active = pg.locator('.detail .v-window-item--active')
      const tabs = pg.locator('.detail [role=tab]')
      const log = active.locator('.term__screen')
      const waitLog = () => log.filter({ hasText: 'Log end' }).waitFor({ timeout: 8000 })
      await waitLog()
      t.eq(`all step tabs at ${width}px`, await tabs.allTextContents(), ['Runtime log', 'Prompt', 'Response', 'Output'])
      const fits = () => tabs.evaluateAll(items => items.every(item => {
        const b = item.getBoundingClientRect()
        return b.left >= 0 && b.right <= innerWidth + 1 && b.top >= 0 && b.bottom <= innerHeight &&
          item.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
      }))
      const readable = () => active.evaluate(el => {
        const b = el.getBoundingClientRect()
        return b.height > innerHeight && b.top >= 60 && b.top <= innerHeight - 300 &&
          el.contains(document.elementFromPoint(b.x + b.width / 2, b.top + 10))
      })
      t.ok(`the runtime log is in view at ${width}px`, await fits() && await readable())
      await pageOnly('the runtime log')
      await active.getByRole('button', { name: 'Raw', exact: true }).click()
      t.ok(`raw output stays literal at ${width}px`, await log.textContent() === logText && await log.locator('img').count() === 0)
      await active.getByRole('button', { name: 'Load earlier' }).click()
      await log.filter({ hasText: 'Older line' }).waitFor({ timeout: 5000 })
      t.eq(`earlier lines extend the log at ${width}px`, await log.textContent(), 'Older line\n' + logText)
      await active.getByRole('button', { name: 'Jump to latest' }).click()
      await waitLog()
      t.eq(`only the latest page remains at ${width}px`, await log.textContent(), logText)
      const box = await log.boundingBox()
      const before = await pg.evaluate(() => scrollY)
      await pg.mouse.move(box.x + box.width / 2, box.y + 30)
      await pg.mouse.wheel(0, 360)
      await pg.waitForFunction(y => scrollY > y, before, { timeout: 4000 })
      t.ok(`the wheel over the log moves the page and keeps tabs pinned at ${width}px`, await fits() && await endInView(log) && await fits())

      const info = pg.locator('.step-info summary')
      await info.click()
      await pageOnly('expanded findings')
      t.ok(`the last finding is reachable at ${width}px`, await endInView(pg.locator('.step-info .finding').last()))
      await info.click()
      for (const label of ['Prompt', 'Response', 'Output']) {
        await pg.getByRole('tab', { name: label, exact: true }).click()
        await active.locator('.markdown-view').filter({ hasText: 'Line 80' }).first().waitFor({ timeout: 5000 })
        await settle()
        await pageOnly(label)
        t.ok(`${label} starts in view at ${width}px`, await readable() && await fits())
        if (label === 'Prompt') {
          const body = active.locator('.markdown-content').first()
          const code = body.locator('pre code')
          t.eq(`literal patch and fenced code at ${width}px`, await code.allTextContents(), [patch, '  const n = 1\n'])
          t.eq(`selecting the patch includes the final newline at ${width}px`, await code.first().evaluate(el => {
            const selection = window.getSelection()
            selection.selectAllChildren(el)
            const text = selection.toString()
            selection.removeAllRanges()
            return text
          }), patch)
          t.eq(`only the real list uses bullets at ${width}px`, await body.locator('li').allTextContents(), ['Check this'])
          t.ok(`markup inside the patch is inert and the next section is intact at ${width}px`,
            await body.locator('pre :is(img, a, li)').count() === 0 && await body.locator('h3').last().textContent() === 'checks.latest')
          t.ok(`compact monospace blocks fit without inner scrolling at ${width}px`, await code.evaluateAll(async blocks => {
            await document.fonts.ready
            const ctx = document.createElement('canvas').getContext('2d')
            return blocks.every(el => {
              const pre = el.parentElement
              const style = getComputedStyle(el)
              ctx.font = style.fontSize + ' ' + style.fontFamily
              const cell = ctx.measureText('i').width
              return ['W', 'ő', 'ű', ' '].every(char => Math.abs(ctx.measureText(char).width - cell) < 0.1) &&
                parseFloat(style.lineHeight) <= 19 && pre.scrollWidth <= pre.clientWidth + 1 && pre.scrollHeight <= pre.clientHeight + 1
            })
          }))
        }
        await active.getByRole('button', { name: 'Raw text', exact: true }).first().click()
        const text = active.locator('.markdown-raw').first()
        if (label === 'Prompt') t.eq(`raw prompt stays unchanged at ${width}px`, await text.textContent(), prompt)
        t.ok(`${label} has its complete raw text at ${width}px`, (await text.textContent()).includes('Line 80'))
        await pageOnly(label + ' raw')
        t.ok(`${label} ends within reach with the tabs pinned at ${width}px`, await endInView(text) && await fits())
      }
      const expand = pg.getByRole('button', { name: 'Expand step view' })
      await pg.locator('.workspace__detail').evaluate(el => el.scrollIntoView({ block: 'start' }))
      const position = await pg.evaluate(() => scrollY)
      await expand.click()
      const dialog = pg.getByRole('dialog', { name: 'Expanded step detail' })
      await dialog.locator('.detail').waitFor({ timeout: 5000 })
      t.ok(`one expanded step at ${width}px`, await active.count() === 1 && await fits())
      t.eq(`the dialog takes over scrolling at ${width}px`, await pg.evaluate(scrollSurfaces), ['workspace__reader'])
      await pg.keyboard.press('Escape')
      await expand.waitFor({ timeout: 5000 })
      await settle()
      t.ok(`Escape preserves Output and page position at ${width}px`, await readable() && await fits() &&
        await pg.locator('.detail [aria-selected=true]').textContent() === 'Output' && await pg.evaluate(() => scrollY) === position)
      await pg.locator('.summary-entry').first().click()
      await pg.locator('.workspace .summary').waitFor({ timeout: 5000 })

      // A pending invocation has no number or recorded answer. The same
      // invocation later receives a number in an ordinary run refresh.
      const last = { ...timeline.at(-1), number: '021' }
      const pending = { invocationId: last.invocationId, role: last.role, stepId: last.stepId, startedAt: last.timing?.startedAt }
      const history = Array.from({ length: 20 }, (_, i) => ({ ...timeline[0], number: String(i + 1).padStart(3, '0'), invocationId: 'earlier-' + i }))
      const inFlight = { ...recorded, status: 'running', endedAt: null, active: [pending], timeline: history }
      running = inFlight
      responseReads = 0
      await pg.goto(url)
      await log.filter({ hasText: 'Working on this step' }).waitFor({ timeout: 8000 })
      const live = steps.locator('.pending--selected')
      await live.evaluate(el => el.scrollIntoView({ block: 'center' }))
      if (width <= 800) await live.click()
      await settle()
      t.eq(`a live step has all four tabs at ${width}px`, await tabs.allTextContents(), ['Runtime log', 'Prompt', 'Response', 'Output'])
      t.ok(`the short live log stays beside or below the last step at ${width}px`, await fits() && await log.evaluate(el => {
        const box = el.getBoundingClientRect()
        return box.top >= 60 && box.bottom <= innerHeight + 1
      }))
      await pageOnly('a live step')
      const short = await log.boundingBox()
      await active.getByRole('button', { name: 'Load earlier' }).click()
      await waitLog()
      t.ok(`the live console grows with its contents at ${width}px`, (await log.boundingBox()).height > short.height + height &&
        await endInView(log) && await fits())
      await pageOnly('a long live log')
      for (const name of ['Prompt', 'Response', 'Output']) {
        await pg.getByRole('tab', { name, exact: true }).click()
        await active.getByRole('status').waitFor({ timeout: 4000 })
        t.ok(`the pending ${name} stays visible at ${width}px`, await fits() && await active.evaluate(el => {
          const b = el.getBoundingClientRect()
          return b.top > 60 && b.bottom <= innerHeight + 1
        }))
      }
      t.eq(`no response is requested without a step number at ${width}px`, responseReads, 0)
      completed = { ...recorded, active: [], timeline: [...history, last] }
      running = null
      await pg.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
      await active.locator('.markdown-view').filter({ hasText: 'Line 80' }).first().waitFor({ timeout: 8000 })
      t.eq(`recording the live step preserves the selected tab at ${width}px`, await pg.locator('.detail [aria-selected=true]').textContent(), 'Output')
      t.ok(`the recorded output replaces the waiting message at ${width}px`, await fits() && await readable() &&
        await pg.locator('.turn--selected .turn__number').textContent() === last.number)
      await pageOnly('the newly recorded step')
      await pg.locator('.summary-entry').first().click()
      await pg.locator('.workspace .summary').waitFor({ timeout: 5000 })

      const toggle = pg.locator('.section-toggle', { hasText: 'Step detail' })
      await toggle.click()
      const hidden = await pg.evaluate(() => localStorage.getItem('devpanel.issue.hidden'))
      await turns.first().click()
      await waitLog()
      t.ok(`a click reveals hidden details for this visit at ${width}px`, await readable() && await fits() &&
        JSON.parse(hidden).includes('detail') && await pg.evaluate(() => localStorage.getItem('devpanel.issue.hidden')) === hidden)
      // A deployment run opened from Full verification uses the same
      // four tabs and state transition. A drive without turns is separate.
      await pg.route(verificationUrl, serveCycle)
      running = inFlight
      await pg.goto(new URL('/verification', url).href)
      await pg.locator('.verify__run .pending').click({ timeout: 8000 })
      await log.filter({ hasText: 'Working on this step' }).waitFor({ timeout: 8000 })
      t.eq(`deployment runs have the same tabs at ${width}px`, await tabs.allTextContents(), ['Runtime log', 'Prompt', 'Response', 'Output'])
      await pg.getByRole('tab', { name: 'Prompt', exact: true }).click()
      await active.getByRole('status').waitFor({ timeout: 4000 })
      // A background update while the user is elsewhere must not jump to the result.
      await pg.evaluate(() => window.scrollTo(0, 0))
      running = null
      await pg.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
      await active.locator('.markdown-view').filter({ hasText: 'Line 80' }).first().waitFor({ timeout: 8000 })
      await settle()
      t.ok(`the deployment prompt updates without moving a reader elsewhere at ${width}px`,
        await pg.evaluate(() => scrollY) === 0 && await pg.locator('.detail [aria-selected=true]').textContent() === 'Prompt')
      await pg.getByRole('tab', { name: 'Runtime log', exact: true }).click()
      await waitLog()
      t.ok(`the complete deployment console can be read at ${width}px`, await endInView(log) && await fits())
      t.eq(`only the page scrolls over a deployment run at ${width}px`, await pg.evaluate(scrollSurfaces), ['page'])
    } finally {
      running = null
      completed = null
      await pg.unroute(verificationUrl, serveCycle)
      await pg.unroute(runUrl, serveRun)
      await pg.unroute(responseUrl, serveReply)
      await pg.unroute(logUrl, serveLog)
      await pg.evaluate(value => {
        if (value === null) localStorage.removeItem('devpanel.issue.hidden')
        else localStorage.setItem('devpanel.issue.hidden', value)
      }, saved)
    }
  }
}
