/*
 * The follow's room (live-follow.js createLiveFollow): joining and leaving the
 * invocation's socket room, and polling while there is none.
 */

export function roomPart (lf) {
  function startPolling () {
    if (lf.pollTimer) return
    lf.state.polling = true
    lf.pollTimer = setInterval(() => { if (lf.state.live && lf.active) lf.catchUp() }, lf.pollMs)
  }
  function stopPolling () {
    if (lf.pollTimer) clearInterval(lf.pollTimer)
    lf.pollTimer = null
    lf.state.polling = false
  }

  function join () {
    if (lf.subscribed || lf.closed || lf.state.detached) return
    lf.subscribed = true
    resubscribe()
  }
  function resubscribe () {
    const mine = lf.epoch
    lf.channel.subscribe().then((ack) => {
      if (!lf.subscribed || lf.closed || mine !== lf.epoch) return
      if (ack?.ok) {
        stopPolling()
        lf.joinGen += 1
        lf.joined = true
        if (lf.tailApplied) lf.catchUp(true)
        else if (!lf.tailLoading) lf.loadTail()
      } else {
        // HTTP never waits on the socket: without a room the viewer reads by polling.
        startPolling()
        lf.changed()
      }
    })
  }
  function leave () {
    if (!lf.subscribed) return
    lf.subscribed = false
    lf.joined = false
    lf.channel.unsubscribe()
    stopPolling()
  }

  const wantsRoom = () => lf.active && lf.state.live && !lf.state.detached && !lf.closed

  return { startPolling, stopPolling, join, resubscribe, leave, wantsRoom }
}
