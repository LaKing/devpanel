import fs from 'node:fs/promises'
import path from 'node:path'

/*
 * Where an issue's waiting between triage and coding is kept (handoffs.mjs): one file per issue, outside its folder,
 * so archiving leaves it readable. Apart from the recorder because issue storage removes it with the issue.
 */
export function handoffFile (issuesDir, project, id) {
  // Both come from requests too: each is one name below .handoffs/, or there is no such file.
  for (const name of [project, id]) if (!isName(name)) throw new Error('not the name of a project or an issue')
  return path.join(issuesDir, '.handoffs', project, `${id}.json`)
}

// eslint-disable-next-line no-control-regex
const isName = (name) => typeof name === 'string' && /^[^./\\\x00-\x1f\x7f][^/\\\x00-\x1f\x7f]*$/.test(name)

/** Whether the issue has its folder: nothing is recorded for one that does not exist, or is packed or deleted meanwhile. */
export const issueStands = async (issuesDir, project, id) => isName(project) && isName(id) &&
  fs.stat(path.join(issuesDir, project, id)).then((s) => s.isDirectory(), (error) => { if (['ENOENT', 'ENAMETOOLONG'].includes(error.code)) return false; throw error })

/** An issue's recorded waiting, segment times in ms, or null when none was recorded. An unreadable file throws. */
export async function readHandoff (issuesDir, project, id) {
  let record
  try { record = JSON.parse(await fs.readFile(handoffFile(issuesDir, project, id), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  return { ...record, segments: (record.segments ?? []).map((s) => ({ ...s, from: Date.parse(s.from), to: Date.parse(s.to) })) }
}

// The recorder is the only writer. A delete must retire its cached entry
// before the same id is available again, even between supervisor readings.
const active = new Map()
const deleting = Symbol('deleting')

export function trackHandoff (file) {
  const entry = {
    current: () => active.get(file) === entry,
    close () { if (entry.current()) active.delete(file) },
    writing: null
  }
  if (active.get(file) !== deleting) active.set(file, entry)
  return entry
}

export async function removeHandoff (issuesDir, project, id, remove = file => fs.rm(file, { force: true })) {
  const file = handoffFile(issuesDir, project, id)
  const entry = active.get(file)
  // The issue's lifecycle locks exclude another delete or a new folder.
  // A concurrent supervisor reading must not cache the file being removed.
  active.set(file, deleting)
  try {
    // Let an atomic rename finish first. The recorder reports write errors.
    await entry?.writing?.catch(() => {})
    await remove(file)
  } finally { active.delete(file) }
}
