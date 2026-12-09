// Full verification part: resuming what a cycle froze.

export function resumePart (fv) {
  // The run each cycle is resuming now, named on its record when the resumes outlive their bound.
  const resumingNow = new WeakMap()

  /**
   * Resume every run of an issue or a run home the freeze paused; one where an operator's pause was
   * pending as well stays paused for that operator. Refusals are recorded, never retried.
   */
  /**
   * Resume the runs paused as full-verification. At a cycle's end (`scope`) only those of its scope: a pause of a
   * project outside it, left by an earlier cycle, is named in `leftPaused` and left to recover() at the next start or
   * to an operator's resume. Without a scope (recover()), every such pause, as before. Once a newer cycle of this
   * process started, none is begun any more (its resumes outlived their bound).
   */
  async function resumeFrozen (record, { scope = null } = {}) {
    for (const p of await fv.issues.listProjects()) {
      const project = p.id ?? p
      // The issues, and the run homes: a run of an earlier cycle this cycle froze is resumed the same way.
      const holders = [...await fv.issues.listIssues(project).catch(() => []), ...(fv.issues.listRunHomes ? await fv.issues.listRunHomes(project).catch(() => []) : [])]
      for (const issue of holders) {
        const latest = issue.latestRun
        if (latest?.status !== 'paused') continue
        const run = await fv.readRun(issue.path, latest.runId).catch(() => null)
        if (run?.pause?.kind !== 'full-verification') continue
        const named = { project, issueId: issue.id, runId: latest.runId }
        if (scope && !scope.includes(project)) { (record.leftPaused ??= []).push({ ...named, cycleId: run.pause.cycleId ?? null, reason: 'outside this cycle\'s scope' }); continue }
        if (run.pause.manualPending) { record.heldForOperator.push(named); continue }
        // A newer cycle started while this one was still resuming (its resumes outlived their bound): never resumed under it.
        if (fv.controls.has(record) && fv.current !== record) { (record.leftPaused ??= []).push({ ...named, cycleId: run.pause.cycleId ?? null, reason: 'a newer cycle started before this one finished resuming' }); continue }
        resumingNow.set(record, named)
        try {
          await fv.supervisor.resume({ ...named, actor: 'service', origin: 'full-verification' })
          record.resumed.push(named)
        } catch (error) {
          record.refused.push({ ...named, reason: error.message })
        } finally {
          resumingNow.delete(record)
        }
      }
    }
  }

  return { resumingNow, resumeFrozen }
}
