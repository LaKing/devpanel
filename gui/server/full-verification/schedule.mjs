// Queue ordinary stages first. A framework depends only on its instances and
// the previous use of its own host. Deferred frameworks cannot be instances.
export async function scheduleStages ({ entries, pools, hostOf, drive, deferred }) {
  const hosts = new Map()
  const jobs = new Map()
  function enqueue (entry, dependencies, work) {
    const host = hostOf(entry)
    const previous = hosts.get(host)
    const job = Promise.all([previous, ...dependencies]).then(() => work(entry))
    hosts.set(host, job)
    jobs.set(entry.project, job)
  }
  for (const entry of entries) enqueue(entry, [], drive)
  for (const [entry, instances] of pools) {
    // Refused instances have a final verdict already and no scheduled job.
    enqueue(entry, instances.map(id => jobs.get(id)), () => deferred(entry, instances))
  }
  // An unexpected error must not thaw the cycle under another host's drive.
  const results = await Promise.allSettled([...jobs.values()])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}
