import fs from 'node:fs/promises'
import path from 'node:path'
import { startStage } from './browser/stage.mjs'
import { openBrowser } from './browser/harness.mjs'

export const name = 'full verification — the dashboard says that the next cycle is due, and starts nothing'

/* docs/tactical-playbooks.md "Full verification cycles": the real server reads the records, the real page shows them. */
export default async function (t) {
  const stage = await startStage()
  const cycleOf = async (daysAgo) => {
    const startedAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString()
    const date = startedAt.slice(0, 10)
    const dir = path.join(stage.issuesDir, '.verification', date)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'cycle.json'), JSON.stringify({ id: `${date}.1`, date, state: 'ended', verdict: 'green', trigger: 'hand', startedAt, endedAt: startedAt, projects: [], outcome: null }))
    return `${date}.1`
  }
  let browser
  try {
    const old = await cycleOf(8)
    browser = await openBrowser(`${stage.origin}/`, { token: stage.token })
    await browser.until(() => browser.all('[data-testid="verification-due"]').length && browser.all('[data-test="cycle-due"]').length, { label: 'the due cycle' })
    const link = browser.all('[data-testid="verification-due"]')[0]
    t.eq('Needs attention links to the page a person starts it on', link.getAttribute('href'), '/verification')
    t.ok('and says which cycle was the last', browser.has(`The last cycle, ${old}, ended green`))
    t.ok('the card says that it is due', browser.has('The next cycle is due since'))
    browser.close()

    await cycleOf(1)
    browser = await openBrowser(`${stage.origin}/`, { token: stage.token })
    await browser.until(() => browser.has('The panel reminds you on'), { label: 'the date of the next reminder' })
    t.eq('a cycle a day ago: nothing waits', browser.all('[data-testid="verification-due"]').length, 0)
    const started = await fs.readdir(path.join(stage.issuesDir, stage.project)).catch(() => [])
    t.eq('and no cycle home was made', started.filter((n) => n.startsWith('.verification-')), [])
  } finally {
    browser?.close()
    await stage.stop?.()
  }
}
