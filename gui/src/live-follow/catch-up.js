/*
 * The follow's socket chunks and its catch-up (live-follow.js createLiveFollow):
 * a chunk commits when it follows the cursor, anything else waits and starts
 * one `after=cursor` catch-up at a time.
 */

export function catchUpPart (lf) {
  function onEntry (event) {
    if (!lf.subscribed || !lf.active || lf.state.detached || lf.closed) return
    const entry = event?.entry
    if (!entry || !Number.isInteger(entry.seq)) return
    if (entry.seq > lf.highestSeen) lf.highestSeen = entry.seq
    const c = lf.cursor()
    if (c !== null && entry.seq <= c) return
    if (c !== null && !lf.catching && Number.isInteger(event.prev) && event.prev === c) {
      lf.commit(entry)
      lf.drain()
      lf.changed()
      return
    }
    lf.buffer(entry, Number.isInteger(event.prev) ? event.prev : -1)
    // Not owed: a running catch-up drains it, and a real gap keeps it going (cursor < highestSeen).
    catchUp()
  }

  function scheduleRetry (fn) {
    if (lf.retryTimer || lf.closed) return
    lf.retryTimer = setTimeout(() => { lf.retryTimer = null; fn() }, lf.retryMs)
  }

  /** `owe`: this call must be followed by a read sent after it (a new join), even if one is running. */
  async function catchUp (owe = false) {
    if (!lf.tailApplied || lf.state.detached || lf.closed || !lf.active) return
    if (lf.catching) { if (owe && lf.checkGeneration) lf.owed = true; return }
    lf.catching = true
    lf.owed = false
    const mine = lf.epoch
    let emptyRetries = 0
    try {
      for (;;) {
        const gen = lf.joinGen
        const from = lf.cursor()
        const page = await lf.fetchPage({ after: from, limit: lf.pageLimit })
        // Hidden, detached or replaced meanwhile: commit nothing and ask for nothing more.
        if (lf.halted(mine) || !lf.active) return
        lf.onPage(page, { kind: 'after', after: from, gen })
        if (page.live) lf.state.live = true
        for (const e of page.entries ?? []) if (e.seq > lf.cursor()) lf.commit(e)
        lf.drain()
        lf.state.error = ''
        lf.changed()
        if (!(page.entries ?? []).length && !page.more && lf.cursor() < lf.highestSeen) {
          if (++emptyRetries > 1) { lf.state.error = 'the live log did not reach the output already delivered'; lf.changed(); return }
          continue
        }
        const current = !lf.checkGeneration || gen === lf.joinGen
        if (current && !page.more && lf.cursor() >= lf.highestSeen && !lf.owed) return
        lf.owed = false
      }
    } catch (error) {
      if (mine !== lf.epoch) return
      lf.state.error = error?.message ?? String(error)
      lf.changed()
      // What was owed stays owed: read again from the cursor.
      lf.owed = true
    } finally {
      if (mine === lf.epoch) {
        lf.catching = false
        if (lf.owed && !lf.closed && !lf.state.detached && lf.active) scheduleRetry(() => catchUp(true))
      }
    }
  }

  return { onEntry, scheduleRetry, catchUp }
}
