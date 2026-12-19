import { io } from 'socket.io-client'
import { reactive, readonly, watch } from 'vue'

import { authToken, hasProxyLogin, markRejected } from '@/auth'

/**
 * One socket for the whole app. Components read `connection` and never touch the
 * socket directly, so there is a single place where server events land.
 */
const state = reactive({
  status: 'connecting', // 'connecting' | 'online' | 'offline'
  attempts: 0,
  latency: null,
  host: null,
  version: null,
  tickMs: 2000,
  metrics: null,
  updatedAt: null,
  /* Whether the process answering is older than the code on disk — the reason a
     freshly built page can call a route the server has never heard of. */
  source: null,
  /* The last `verification:changed` event of the full verification: the
     dashboard card and the verification page reload when it moves. */
  verification: null,
  /* Counts connections: a page synchronized on an earlier one is not current on this one. */
  epoch: 0,
  /* Counts returns of the tab from hidden or from the back-forward cache: pages refresh on each. */
  resumes: 0,
  error: null
})

// No URL: connect back to the origin that served the page. In dev that is the
// Vite server, which proxies /socket.io through to the Node backend.
// The socket carries run events, so it authenticates like the API. It stays
// closed until a token or a verified proxy login exists, rather than hammering the
// server with refusals. The proxy login rides on the browser's own Basic header.
export const socket = io({
  path: '/socket.io',
  transports: ['websocket', 'polling'],
  reconnectionDelay: 500,
  reconnectionDelayMax: 5000,
  timeout: 8000,
  autoConnect: false,
  auth: (cb) => cb({ token: authToken.value })
})

// A cold page can mount just before the socket handshake completes. Read
// once on that first connection, with an HTTP fallback if it is slow or
// unavailable. A later reconnect always resynchronizes the page.
export function followReads (read, reconnect = read) {
  let fallback
  let started = false
  function connected () {
    clearTimeout(fallback)
    if (started) return reconnect()
    started = true
    return read()
  }
  socket.on('connect', connected)
  if (state.epoch === 0 && state.status === 'connecting') fallback = setTimeout(connected, 150)
  else connected()
  return () => {
    clearTimeout(fallback)
    socket.off('connect', connected)
  }
}

function connectWithToken () {
  if (!authToken.value && !hasProxyLogin.value) { socket.disconnect(); return }
  socket.disconnect()
  socket.connect()
}

watch([authToken, hasProxyLogin], connectWithToken, { immediate: true })

socket.on('connect', () => {
  state.epoch++
  state.status = 'online'
  state.attempts = 0
  state.error = null
  measureLatency()
})

socket.on('disconnect', (reason) => {
  state.status = 'offline'
  state.latency = null
  state.error = reason
})

socket.io.on('reconnect_attempt', (attempt) => {
  state.status = 'connecting'
  state.attempts = attempt
})

socket.on('connect_error', (err) => {
  state.status = 'offline'
  state.error = err.message
  // A refused handshake is an auth problem, not a network one.
  if (/unauthoris|unauthoriz/i.test(err.message)) {
    markRejected()
    socket.disconnect()
  }
})

socket.on('hello', (payload) => {
  state.host = payload.host
  state.version = payload.version ?? null
  state.tickMs = payload.tickMs
  applyMetrics(payload.metrics)
})

socket.on('metrics', applyMetrics)
// `seq` counts events: two in the same millisecond are still two changes (a timestamp would merge them).
let verificationSeq = 0
socket.on('verification:changed', (event) => { state.verification = { ...event, at: Date.now(), seq: ++verificationSeq } })

function applyMetrics (metrics) {
  if (!metrics) return
  state.metrics = metrics
  if (metrics.source) state.source = metrics.source
  state.updatedAt = Date.now()
}

function measureLatency () {
  const sentAt = Date.now()
  socket.timeout(5000).emit('ping:check', sentAt, (err, echoed) => {
    if (err || echoed !== sentAt) return
    state.latency = Date.now() - sentAt
  })
}

// Keep the latency reading fresh without spamming the server.
setInterval(() => {
  if (state.status === 'online') measureLatency()
}, 10_000)

// A sleeping or hidden tab gets no events it can trust; coming back is a reason to read again.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') state.resumes++ })
}
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (event) => { if (event.persisted) state.resumes++ })
}

export const connection = readonly(state)
