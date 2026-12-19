import { loadConfig } from '../server/config/load.mjs'
import { supervisorCatalog, readingPart } from '../server/top-supervisor.mjs'
import { sandbox } from './helpers.mjs'

export const name = 'top supervisor — one catalogue reading per prompt'

export default async function (t) {
  const root = await sandbox()
  let loads = 0, samples = 0, checks = 0, first, held = false, fault = false
  const tools = supervisorCatalog({
    root,
    load: async options => {
      const config = await loadConfig(options)
      first = config.roster.keys().next().value
      config.projects.set('example', { infrastructure: { generation: ++loads } })
      return config
    },
    availability: {
      async active () {
        checks++
        if (fault) throw Error('unreadable')
        return held ? [{ modelId: first, reason: 'cooldown', exhaustedUntil: '2099-01-01' }] : []
      }
    },
    modelPerformance: { snapshot () { samples++; return { models: {} } } }
  })
  const { contextForPrompt } = readingPart({ tools, state: {} })
  const prompt = async () => (await contextForPrompt({}, [{ id: 'example' }, { id: 'unknown' }])).fields
  const a = await prompt()
  t.eq('one read for every project, playbook and seat', [loads, checks, samples], [1, 1, 1])
  t.eq('project and missing project from the same reading', a.infrastructure, { example: { generation: 1 }, unknown: null })
  t.ok('the catalogue covers multiple seats and playbooks', a.seatModels.length > 1 && a.playbooks.length > 1)
  t.eq('no initial hold', a.seatModels[0].available, true)
  held = true
  const b = await prompt()
  t.eq('the next prompt rereads all three sources', [loads, checks, samples, b.infrastructure.example.generation], [2, 2, 2, 2])
  const model = b.seatModels.find(m => m.id === first)
  t.eq('verified status survives an availability change', [model.available, model.unavailable?.reason, model.verified], [false, 'cooldown', a.seatModels[0].verified])
  t.ok('the hold only applies to its model', b.seatModels.slice(1).every(m => m.available))
  held = false
  t.eq('an explicit context request sees a release immediately', (await tools.seatModels())[0].available, true)
  fault = true
  t.ok('an unreadable availability file cannot claim free seats', (await tools.seatModels()).every(m => m.available === null && m.unavailable?.reason))
}
