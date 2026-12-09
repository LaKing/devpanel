/*
 * The follow's initial tail (live-follow.js createLiveFollow): it sets the
 * cursor exactly once, and starting the follow reads it.
 */

export function tailPart (lf) {
  async function loadTail () {
    const mine = lf.epoch
    lf.tailLoading = true
    try {
      const page = await lf.fetchPage({ tail: lf.tail })
      if (mine !== lf.epoch || lf.closed || lf.tailApplied) return
      lf.onPage(page, { kind: 'tail', gen: lf.joinGen })
      lf.tailApplied = true
      lf.state.entries = []
      lf.bytes = 0
      for (const e of page.entries ?? []) lf.commit(e)
      if (!lf.state.entries.length) lf.state.base = page.next ?? 0
      lf.state.earlier = Boolean(page.earlier) || lf.state.earlier
      if (page.live) lf.state.live = true
      lf.state.loading = false
      lf.state.error = ''
      lf.drain()
      lf.changed()
      if (lf.wantsRoom()) lf.join()
      if (lf.joined) lf.catchUp()
    } catch (error) {
      if (mine !== lf.epoch) return
      lf.state.loading = false
      lf.state.error = error?.message ?? String(error)
      lf.changed()
      // No cursor yet: read the tail again, but only while the viewer is shown; showing it resumes this.
      lf.scheduleRetry(() => { if (mine === lf.epoch && !lf.tailApplied && lf.active) loadTail() })
    } finally {
      if (mine === lf.epoch) lf.tailLoading = false
    }
  }

  function start () {
    if (lf.wantsRoom()) lf.join()
    loadTail()
  }

  return { loadTail, start }
}
