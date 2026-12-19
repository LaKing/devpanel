// Stored selftest results: which module content is being tested now, so that no two runs test the same at once.

/*
 * Claims live in this process, as every run of the panel does: a dead panel holds none. A drive takes all of its
 * contents in one step, directly before its test command, when it already holds its module locks, its slot and its
 * instance, and keeps them until the drive has ended and what failed or was cut short is voided (drive.mjs conclude).
 * It waits for no other run meanwhile, and a waiter holds no content: so no cycle can close through a claim.
 *
 * A waiter hears the end of every drive that tests one of its contents while it waits, not only of those it found when
 * it began: it may wait for one holder through several drives of another, and the last word on a content counts.
 */
const held = new Map()
const waiters = new Set()

export const claimKey = ({ dir, checksum }) => `${dir}\0${checksum}`

/**
 * Take every content of `contents` ([{ dir, checksum }]), waiting while another drive tests one of them:
 * `{ release(passed), handed }`, or null when `signal` ended the wait. `handed` maps the key of a content this drive
 * waited for to what its last holder passed with ({ record, testedAt }); `release` is told what this drive passed with.
 * `onWait({ phase, holders })` is called as a wait begins and ends.
 */
export async function claimContents (contents, { holder, signal = null, onWait = null }) {
  const keys = [...new Set(contents.map(claimKey))]
  const handed = new Map()
  const waiter = { keys: new Set(keys), handed }
  let waiting = false
  for (;;) {
    if (signal?.aborted) { waiters.delete(waiter); if (waiting) await onWait?.({ phase: 'end' }); return null }
    const others = [...new Set(keys.map((k) => held.get(k)).filter(Boolean))]
    if (!others.length) break
    if (!waiting) {
      waiting = true
      waiters.add(waiter)
      try { await onWait?.({ phase: 'start', holders: others.map((c) => c.holder) }) } catch (error) { waiters.delete(waiter); throw error }
      // The wait's record took a moment: what stood in the way may be gone by now.
      continue
    }
    let stop
    const aborted = new Promise((resolve) => { stop = resolve; signal?.addEventListener('abort', resolve, { once: true }) })
    await Promise.race([Promise.all(others.map((c) => c.done)), aborted])
    signal?.removeEventListener('abort', stop)
  }
  // Nothing is awaited between the look above and this.
  waiters.delete(waiter)
  const claim = { holder, released: false }
  claim.done = new Promise((resolve) => { claim.finish = resolve })
  for (const k of keys) held.set(k, claim)
  const acquired = {
    handed,
    release (passed = new Map()) {
      if (claim.released) return
      claim.released = true
      for (const k of keys) {
        if (held.get(k) === claim) held.delete(k)
        for (const w of waiters) if (w.keys.has(k)) passed.has(k) ? w.handed.set(k, passed.get(k)) : w.handed.delete(k)
      }
      claim.finish()
    }
  }
  // The caller cannot release a claim it has not received yet. Keep the
  // contents reserved during the journal write, then wake any new waiters
  // if the write failed or the run stopped in the meantime.
  if (waiting) {
    try { await onWait?.({ phase: 'end' }) } catch (error) {
      acquired.release()
      throw error
    }
    if (signal?.aborted) { acquired.release(); return null }
  }
  return acquired
}

/** The holders of every claim standing now (tests, and the page's wait). */
export const standingClaims = () => [...new Set(held.values())].map((c) => c.holder)
