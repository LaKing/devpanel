import fs from 'node:fs/promises'
import path from 'node:path'
import { startStage } from './browser/stage.mjs'
import { openBrowser } from './browser/harness.mjs'

export const name = 'delivery dashboard authentication, coverage and navigation'
export default async function (t) {
  const stage = await startStage()
  try {
    const id = '2026-01-01-delivery'
    const dir = path.join(stage.issuesDir, '.archive', stage.project)
    await fs.mkdir(dir, { recursive: true })
    const run = runId => ({ runId, status: 'blocked', startedAt: new Date(Date.now() - 15000).toISOString(), endedAt: new Date(Date.now() - 2000).toISOString(),
      playbook: { id: 'implementation' }, checkHistory: [{ result: 'failed', namedFailures: [{ module: 'core/m', test: 'm/test' }],
        runs: [{ resources: { host: { peakInPagesPerSec: 501 }, instance: { MemorySwapPeak: 4096 } } }] }] })
    await fs.writeFile(path.join(dir, id + '.runs.json'), JSON.stringify([run('one'), run('two')]))
    t.eq('authenticated endpoint only', (await fetch(stage.origin + '/api/delivery-health')).status, 401)
    const result = await stage.request('/api/delivery-health')
    t.eq('actual route includes archive', [result.status, result.body?.total?.runs], [200, 2])
    const browser = await openBrowser(stage.origin + '/', { token: stage.token })
    try {
      await browser.until(() => browser.has('Tests blocking multiple runs'))
      const section = browser.window.document.querySelector('[aria-labelledby="delivery-title"]')
      t.ok('no assumed zero for older drives', section.textContent.includes('No recorded reuse figures'))
      t.ok('host swap rate kept apart from instance usage', section.textContent.includes('Swap-in 501 pages/s') && section.textContent.includes('Instance swap'))
      t.eq('links to most recent evidence', section.querySelector('a').getAttribute('href'), '/projects/' + stage.project + '/' + id + '?run=' + result.body.recurring[0].last.runId)
      const filter = section.querySelector('select')
      filter.value = stage.project
      filter.dispatchEvent(new browser.window.Event('change'))
      await browser.until(() => !section.querySelector('.row small'))
      t.ok('focused project retains the warning', section.textContent.includes('2 runs · 1 issue'))
    } finally { browser.close() }
  } finally { await stage.stop() }
}
