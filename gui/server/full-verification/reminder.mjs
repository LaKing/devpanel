// Full verification part: the reminder that a cycle is due. It starts nothing: a person starts the run.
import fs from 'node:fs/promises'
import path from 'node:path'

const DAY = 24 * 60 * 60 * 1000

/**
 * The newest cycle that ran to its end, whatever its verdict. An interrupted or failed cycle tested nothing as a whole, so
 * it moves no date; a record that cannot be read is passed over (at worst a reminder too many). Newest first and stopped at
 * the first match: the Needs attention list and the notifier ask every few seconds, and all the records together are large.
 */
async function lastEnded (verificationDir) {
  const names = await fs.readdir(verificationDir).catch((error) => { if (error.code === 'ENOENT') return []; throw error })
  for (const date of names.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse()) {
    const files = (await fs.readdir(path.join(verificationDir, date))).filter((n) => /^cycle(\.\d+)?\.json$/.test(n))
    const records = await Promise.all(files.map((n) => fs.readFile(path.join(verificationDir, date, n), 'utf8').then(JSON.parse).catch(() => null)))
    const ended = records.filter((r) => r?.state === 'ended' && Number.isFinite(Date.parse(r.startedAt ?? ''))).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    if (ended.length) return ended[0]
  }
  return null
}

export function reminderPart (fv) {
  /**
   * When the next cycle is due: `fullVerification.remindAfterDays` after the last one began, so a weekly rhythm does not
   * drift by a cycle's length. Null when reminders are off (0) or no cycle ever ended here: an installation that does not
   * use cycles is not reminded of them. `due` is false while a cycle or its run is being started or driven.
   */
  async function reminder () {
    const days = fv.remindAfterDays()
    if (!days) return null
    const last = await lastEnded(fv.verificationDir)
    if (!last) return null
    const dueAt = new Date(Date.parse(last.startedAt) + days * DAY).toISOString()
    const busy = Boolean(fv.running || fv.entrance?.busy?.())
    return { days, dueAt, due: !busy && fv.clock.iso() >= dueAt, last: { id: last.id, startedAt: last.startedAt, verdict: last.verdict ?? null } }
  }

  return { reminder }
}
