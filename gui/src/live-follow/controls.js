/*
 * What a viewer calls on its follow (live-follow.js createLiveFollow): shown or
 * hidden, live, Load earlier, back to the latest, close.
 */

export function controlsPart (lf) {
  return {
    /** The viewer was shown (true) or hidden (false). Hidden, it holds no room and reads nothing. */
    setActive (value) {
      lf.active = Boolean(value)
      if (!lf.active) {
        lf.leave()
        // No automatic read fires while hidden; what it owed resumes when shown.
        if (lf.retryTimer) { clearTimeout(lf.retryTimer); lf.retryTimer = null }
        return
      }
      if (!lf.tailApplied && !lf.tailLoading && !lf.closed && !lf.state.detached) lf.loadTail()
      if (lf.wantsRoom()) lf.join()
    },
    /** The invocation is in flight: a visible viewer subscribes. */
    setLive (value) {
      if (value) lf.state.live = true
      if (lf.wantsRoom()) lf.join()
    },
    /**
     * Older retained output, before the first entry held. Detaches from the live
     * stream before asking, so the window cannot move under the request; one
     * request at a time, and an answer that no longer meets the window is dropped.
     */
    loadEarlier () {
      if (lf.earlierLoading) return lf.earlierLoading
      const first = lf.state.entries[0]?.seq
      if (first == null) return Promise.resolve()
      lf.state.detached = true
      lf.leave()
      lf.pending = new Map()
      lf.pendingSize = 0
      lf.changed()
      const mine = lf.epoch
      lf.earlierLoading = (async () => {
        try {
          const page = await lf.fetchPage({ before: first, limit: lf.pageLimit })
          if (mine !== lf.epoch || lf.closed || lf.state.entries[0]?.seq !== first) return
          lf.onPage(page, { kind: 'before', before: first, gen: lf.joinGen })
          const older = (page.entries ?? []).filter((e) => e.seq < first)
          lf.state.entries = [...older, ...lf.state.entries]
          lf.bytes = lf.state.entries.reduce((n, e) => n + lf.entryBytes(e), 0)
          while (lf.state.entries.length > lf.maxEntries || (lf.bytes > lf.maxBytes && lf.state.entries.length > 1)) lf.bytes -= lf.entryBytes(lf.state.entries.pop())
          lf.state.earlier = Boolean(page.earlier)
          lf.state.error = ''
          lf.changed()
        } catch (error) {
          if (mine === lf.epoch) { lf.state.error = error?.message ?? String(error); lf.changed() }
        } finally {
          if (mine === lf.epoch) lf.earlierLoading = null
        }
      })()
      return lf.earlierLoading
    },
    /** Back to the newest output and following it. */
    jumpToLatest () {
      lf.epoch += 1
      lf.leave()
      lf.catching = false
      lf.owed = false
      lf.tailApplied = false
      lf.tailLoading = false
      lf.earlierLoading = null
      if (lf.retryTimer) { clearTimeout(lf.retryTimer); lf.retryTimer = null }
      lf.pending = new Map()
      lf.pendingSize = 0
      lf.highestSeen = 0
      Object.assign(lf.state, { entries: [], earlier: false, detached: false, error: '', loading: true, base: 0 })
      lf.bytes = 0
      lf.changed()
      lf.start()
    },
    close () {
      lf.closed = true
      lf.epoch += 1
      lf.leave()
      lf.stopPolling()
      if (lf.retryTimer) { clearTimeout(lf.retryTimer); lf.retryTimer = null }
      lf.channel.close()
    }
  }
}
