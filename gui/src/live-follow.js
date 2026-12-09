/*
 * Following one invocation's live output: the persisted log read in bounded
 * pages over HTTP, and the chunks the socket delivers to a subscribed viewer.
 * Free of Vue, so the ordering rules can be tested as functions of their
 * inputs and the transport test can drive the real thing.
 *
 * The rules, in short:
 *  - The cursor is the seq of the last committed entry. It is null until the
 *    initial tail sets it, exactly once (a failed tail read is retried); later
 *    resumes read `after=cursor`, so it never moves back.
 *  - The server writes a chunk before it emits it, and each socket chunk names
 *    `prev`, the seq of the entry before it in the file (seqs can skip: a capped
 *    log keeps its exit marker). A socket chunk commits only when prev === cursor;
 *    anything else waits in `pending` and starts a catch-up.
 *  - One catch-up at a time, `after=cursor` pages committed in file order. While
 *    it runs only it commits; socket chunks wait. It ends only on a page that was
 *    asked for after the latest subscribe ack (join generation), says no more,
 *    and has brought the cursor up to the highest seq the socket ever delivered.
 *    A failed read is retried; it never drops what is owed.
 *  - A hidden viewer reads nothing more: a catch-up in flight stops before
 *    committing or asking again, and resumes from the cursor when shown.
 *  - `pending` past its cap is cleared, never trimmed: those entries are on
 *    disk, and `highestSeen` keeps the catch-up going until it has read them.
 *  - The window is bounded in entries and in serialized UTF-8 bytes; only the
 *    oldest committed entries are dropped, and what was dropped can be loaded
 *    again (earlier). Loading earlier detaches first, one request at a time.
 */

import { windowPart } from './live-follow/window.js'
import { catchUpPart } from './live-follow/catch-up.js'
import { roomPart } from './live-follow/room.js'
import { tailPart } from './live-follow/tail.js'
import { controlsPart } from './live-follow/controls.js'

export const PAGE_LIMIT = 500
export const TAIL = 1000
export const MAX_ENTRIES = 5000
export const MAX_BYTES = 4 * 1024 * 1024
const PENDING_ENTRIES = 2000
const PENDING_BYTES = 4 * 1024 * 1024
const POLL_MS = 2000
const RETRY_MS = 1000

/** UTF-8 length of a string, without allocating its encoding. */
export function utf8Length (text) {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) { n += 4; i++ }
    else n += 3
  }
  return n
}

/* The whole entry as it travels: serialized, metadata and escaping included. */
const sizes = new WeakMap()
export function entryBytes (entry) {
  if (!entry || typeof entry !== 'object') return 0
  let n = sizes.get(entry)
  if (n === undefined) { n = utf8Length(JSON.stringify(entry)); sizes.set(entry, n) }
  return n
}

/**
 * channel: liveChannel() (subscribe / unsubscribe / onEntry / onConnect / close).
 * fetchPage(query): resolves a bounded page `{ entries, more, earlier, live, ... }`.
 * active: the viewer is visible; live: the invocation is (or was) in flight.
 */
export function createLiveFollow ({
  channel, fetchPage, pageLimit = PAGE_LIMIT, tail = TAIL,
  maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES, pendingEntries = PENDING_ENTRIES, pendingBytes = PENDING_BYTES,
  active = true, live = false, onChange = () => {}, onPage = () => {}, pollMs = POLL_MS, retryMs = RETRY_MS,
  checkGeneration = true // test-only: false drops the join generation and the owed re-read, to show what they prevent
} = {}) {
  const lf = {
    channel, fetchPage, pageLimit, tail, maxEntries, maxBytes, pendingEntries, pendingBytes,
    onChange, onPage, pollMs, retryMs, checkGeneration, entryBytes,
    active,
    state: { entries: [], earlier: false, detached: false, polling: false, error: '', live: Boolean(live), loading: true, cursor: null, base: 0 },
    bytes: 0,
    pending: new Map(), // prev -> entry
    pendingSize: 0,
    highestSeen: 0,
    joinGen: 0,
    subscribed: false,
    joined: false,
    catching: false,
    owed: false, // a catch-up was asked for while one ran (a rejoin, a gap, a show)
    tailApplied: false,
    tailLoading: false,
    earlierLoading: null,
    epoch: 0,
    pollTimer: null,
    retryTimer: null,
    closed: false
  }
  Object.assign(lf, windowPart(lf), catchUpPart(lf), roomPart(lf), tailPart(lf))
  const controls = controlsPart(lf)

  channel.onEntry(lf.onEntry)
  channel.onConnect(() => { if (lf.subscribed && !lf.closed) lf.resubscribe() })

  return { state: lf.state, start: lf.start, ...controls }
}

/**
 * Reading one clipped entry a part at a time, holding one part. Every answer
 * is bound to the request that asked for it (invocation, seq, offset and a
 * request number): a slower or overlapping answer is never shown and never
 * used to work out the next offset.
 */
export function createSlicer ({ fetchSlice, onChange = () => {} }) {
  const state = { invocationId: null, seq: null, slice: null, loading: false, error: '' }
  let request = 0
  let starts = []

  async function show (offset) {
    const mine = ++request
    const { invocationId, seq } = state
    state.loading = true
    onChange(state)
    try {
      const slice = await fetchSlice(seq, offset)
      if (mine !== request || invocationId !== state.invocationId || seq !== state.seq) return
      if (slice?.seq !== seq || slice.offset !== offset || (slice.invocationId != null && slice.invocationId !== invocationId)) return
      state.slice = slice
      state.error = ''
    } catch (error) {
      if (mine === request) state.error = error?.message ?? String(error)
    } finally {
      if (mine === request) { state.loading = false; onChange(state) }
    }
  }

  return {
    state,
    /** Open entry `seq` of `invocationId` at its first part, or close it when it is already open. */
    toggle (invocationId, seq) {
      if (state.seq === seq && state.invocationId === invocationId) { this.reset(); return }
      request += 1
      Object.assign(state, { invocationId, seq, slice: null, error: '' })
      starts = []
      return show(0)
    },
    next () {
      const s = state.slice
      if (state.loading || !s || s.done) return
      starts.push(s.offset)
      return show(s.offset + s.text.length)
    },
    previous () {
      if (state.loading || !starts.length) return
      return show(starts.pop())
    },
    hasPrevious: () => starts.length > 0,
    reset () {
      request += 1
      starts = []
      Object.assign(state, { invocationId: null, seq: null, slice: null, loading: false, error: '' })
      onChange(state)
    }
  }
}
