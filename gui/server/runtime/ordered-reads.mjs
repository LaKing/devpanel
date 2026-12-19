// Fixed-width read pool. Consumers see input order even if reads finish out of
// order. Drain started work on failure before the caller can release a lock.
export async function orderedReads (items, width, read) {
  if (!Number.isInteger(width) || width < 1) throw new RangeError('read concurrency must be a positive integer')
  const values = new Array(items.length)
  let cursor = 0
  let failure
  async function worker () {
    while (!failure && cursor < items.length) {
      const index = cursor++
      try { values[index] = await read(items[index]) } catch (error) {
        // A worker can already be on its second item when another fails on
        // its first. Report the first failing input, independent of timing.
        if (!failure || index < failure.index) failure = { index, error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker))
  if (failure) throw failure.error
  return values
}
