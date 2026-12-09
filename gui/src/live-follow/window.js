/*
 * The follow's window (live-follow.js createLiveFollow): the cursor, committing
 * entries within the bounds, and the pending entries waiting for their prev.
 */

export function windowPart (lf) {
  const cursor = () => (lf.tailApplied ? (lf.state.entries.at(-1)?.seq ?? lf.state.base) : null)
  const changed = () => { lf.state.cursor = cursor(); lf.onChange(lf.state) }
  const halted = (mine) => mine !== lf.epoch || lf.closed || lf.state.detached

  function trimFront () {
    while (lf.state.entries.length > lf.maxEntries || (lf.bytes > lf.maxBytes && lf.state.entries.length > 1)) {
      const dropped = lf.state.entries.shift()
      lf.bytes -= lf.entryBytes(dropped)
      lf.state.base = dropped.seq
      lf.state.earlier = true
    }
  }

  function commit (entry) {
    lf.state.entries.push(entry)
    lf.bytes += lf.entryBytes(entry)
    trimFront()
  }

  function drain () {
    const c = cursor()
    for (const [prev, e] of lf.pending) if (e.seq <= c) { lf.pending.delete(prev); lf.pendingSize -= lf.entryBytes(e) }
    while (lf.pending.has(cursor())) {
      const e = lf.pending.get(cursor())
      lf.pending.delete(cursor())
      lf.pendingSize -= lf.entryBytes(e)
      commit(e)
    }
  }

  function buffer (entry, prev) {
    if (lf.pending.has(prev)) return
    lf.pending.set(prev, entry)
    lf.pendingSize += lf.entryBytes(entry)
    if (lf.pending.size > lf.pendingEntries || lf.pendingSize > lf.pendingBytes) { lf.pending = new Map(); lf.pendingSize = 0 }
  }

  return { cursor, changed, halted, trimFront, commit, drain, buffer }
}
