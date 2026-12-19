import { reactive } from 'vue'

import { api } from '@/api'
import { followReads, socket } from '@/socket'

/*
 * What the panel is doing, for the app bar: live runs and their agents, what
 * is waiting on a person, and where the supervisor stands. One store, one set
 * of requests, however many widgets read it.
 *
 * Refreshed when something changes (socket events, debounced) and on a slow
 * poll for runs another process drives. Output chunks and activity pings
 * change nothing here and are ignored. A failed refresh keeps the last
 * reading: a missed poll is not evidence that everything stopped.
 */

const empty = () => ({ runs: [], attention: [], supervisor: null, read: {}, errors: {} })
export const panel = reactive(empty())
let generation = 0
let reading = false

let users = 0
let stopReads
let poller = null
let pending = null
// A server that predates /api/supervisor/status (not yet restarted) is read
// through the full endpoint, less often.
let fullSupervisor = false
let lastFull = 0

async function supervisorStatus () {
  if (!fullSupervisor) {
    try {
      const brief = await api.supervisorStatus()
      if (brief && typeof brief.status === 'string') return brief
      fullSupervisor = true
    } catch (err) { if (err.status !== 404) throw err; fullSupervisor = true }
  }
  if (Date.now() - lastFull < 30_000 && panel.supervisor) return panel.supervisor
  lastFull = Date.now()
  const s = await api.supervisor()
  const last = (s.messages ?? []).findLast((m) => m.role === 'assistant')
  return { status: s.status, finishing: Boolean(s.finishing), reason: s.reason ?? null, model: s.model?.title ?? s.model?.id ?? null, pending: s.pending?.kind ?? null,
    calls: s.calls ?? 0, starts: s.starts ?? 0, limits: s.limits ?? {}, costUsd: s.costUsd ?? 0, cost: s.cost ?? null, ownedRuns: (s.ownedRuns ?? []).length, last: last ? { text: String(last.text ?? '').slice(0, 280), at: last.at } : null }
}

// Share the app bar's agent and attention requests with the dashboard. Each
// result renders as it arrives, even if a different endpoint is slow or down.
export async function refreshPanel () {
  if (!users) return
  const ticket = ++generation
  reading = true
  clearTimeout(pending)
  const read = async (key, request) => {
    try {
      const result = await request()
      if (ticket !== generation) return
      panel[key] = result
      delete panel.errors[key]
    } catch (e) {
      if (ticket === generation) panel.errors[key] = e.message || 'Refresh failed'
    } finally {
      if (ticket === generation) panel.read[key] = true
    }
  }
  await Promise.all([read('runs', api.listAgents), read('attention', api.listAttention), read('supervisor', supervisorStatus)])
  if (ticket === generation) reading = false
}

function onChange (payload) {
  if (payload?.type === 'live' || payload?.type === 'activity') return
  clearTimeout(pending)
  pending = setTimeout(refreshPanel, 300)
}

/** Start following (counted); returns the function that stops. */
export function followPanel () {
  if (users++ === 0) {
    stopReads = followReads(refreshPanel)
    poller = setInterval(() => { if (!reading) refreshPanel() }, 10_000)
    socket.on('run:event', onChange)
    socket.on('issues:changed', onChange)
    socket.on('supervisor:changed', onChange)
  }
  return () => {
    if (--users > 0) return
    clearInterval(poller)
    clearTimeout(pending)
    socket.off('run:event', onChange)
    socket.off('issues:changed', onChange)
    socket.off('supervisor:changed', onChange)
    stopReads()
    generation++
    reading = false
    lastFull = 0
    fullSupervisor = false
    Object.assign(panel, empty())
  }
}
