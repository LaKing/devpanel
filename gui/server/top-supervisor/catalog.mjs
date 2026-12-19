import { loadConfig } from '../config/load.mjs'
import { projectInfrastructure } from '../infrastructure.mjs'
import { performanceForModel } from '../model-performance.mjs'
import { listPlaybooks } from '../runs-api.mjs'

// A supervisor prompt needs one view of the projects, playbooks and seats.
// Keep it local to that read. A later prompt or get_context sees edits and
// newly exhausted models, including changes made in a different process.
export function supervisorCatalog ({ root, availability, modelPerformance, load = loadConfig }) {
  // Runs have a wider choice of models than the supervisor. Evidence of
  // access and today's cooldown answer different questions.
  async function seats (config) {
    const active = await availability.active().catch(() => null)
    const holds = new Map((active ?? []).map(record => [record.modelId, record]))
    const performance = modelPerformance?.snapshot()
    return [...config.roster.values()].map(m => {
      const cooling = holds.get(m.id)
      return {
        id: m.id, title: m.title ?? m.id, harness: m.harness, profile: m.profile ?? 'default', account: m.account ?? null,
        contextWindow: m.contextWindow ?? null, efforts: m.efforts ?? null, defaultEffort: m.defaultEffort ?? null,
        verified: m.verification?.status === 'verified',
        verification: { status: m.verification?.status ?? 'unknown', at: m.verification?.verifiedAt ?? null, method: m.verification?.method ?? null },
        available: active === null ? null : !cooling,
        // Measured hello-world performance. Role costs and durations live in the overview.
        performance: performanceForModel(performance, m),
        unavailable: active === null ? { until: null, assumed: false, reason: 'Model availability could not be read' }
          : cooling ? { until: cooling.exhaustedUntil, assumed: Boolean(cooling.assumed), reason: cooling.reason ?? null } : null,
        notes: typeof m.notes === 'string' ? m.notes.trim().slice(0, 800) : null
      }
    })
  }
  const readers = config => ({
    playbooks: () => listPlaybooks({ root, config }),
    seatModels: async () => seats(config ?? await load({ root })),
    infrastructure: project => projectInfrastructure(project, { root, config })
  })
  return { ...readers(), promptCatalog: async () => readers(await load({ root })) }
}
