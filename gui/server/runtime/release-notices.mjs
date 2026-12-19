// A local release only asks a waiter to retry its normal disk admission.
// Keep polling for other processes and for notices older than the small
// history. Reading the version before trying the lock covers a release
// between a refusal and the waiter's event and journal writes.
export function releaseNotices () {
  const recent = new Map()
  const waiting = new Map()
  let version = 0

  function released (key) {
    recent.delete(key)
    recent.set(key, ++version)
    if (recent.size > 256) recent.delete(recent.keys().next().value)
    for (const ready of waiting.get(key) ?? []) ready()
  }

  function wait (keys, since, pollMs, signal) {
    if (signal?.aborted || keys.some(key => recent.get(key) > since)) return Promise.resolve()
    return new Promise(resolve => {
      function ready () {
        clearTimeout(timer)
        signal?.removeEventListener('abort', ready)
        for (const key of keys) {
          const set = waiting.get(key)
          set?.delete(ready)
          if (!set?.size) waiting.delete(key)
        }
        resolve()
      }
      const timer = setTimeout(ready, pollMs)
      signal?.addEventListener('abort', ready, { once: true })
      for (const key of keys) {
        if (!waiting.has(key)) waiting.set(key, new Set())
        waiting.get(key).add(ready)
      }
    })
  }
  return { version: () => version, released, wait }
}
