import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { constants as fsConstants } from 'node:fs'

// Atomic visibility and acknowledged durability are separate guarantees.
// Callers that update shared state must also lock the whole read/modify/write.
export function persistence (io = fs) {
  const use = async (handle, action) => {
    let failure
    try { return await action(handle) } catch (error) { failure = error; throw error } finally {
      try { await handle.close() } catch (error) { if (!failure) throw error }
    }
  }
  const syncDir = async dir => use(await io.open(dir, 'r'), handle => handle.sync())
  const prepare = async (file, parents = true) => {
    const dir = path.dirname(file)
    if (parents) {
      const created = await io.mkdir(dir, { recursive: true })
      if (created) {
        // Sync each newly created directory and the existing parent that now references it.
        const stopAt = path.dirname(created)
        for (let current = dir; ; current = path.dirname(current)) {
          await syncDir(current)
          if (current === stopAt || path.dirname(current) === current) break
        }
      }
    }
    return dir
  }
  // `parents: false` fails with ENOENT rather than bring back a directory that has gone.
  const writeAtomic = async (file, data, { mode = 0o600, parents = true } = {}) => {
    const dir = await prepare(file, parents)
    const tmp = `${file}.${crypto.randomUUID()}.tmp`
    let failure
    try {
      const handle = await io.open(tmp, 'wx', mode)
      await use(handle, async h => { await h.writeFile(data); await h.sync() })
      await io.rename(tmp, file)
      await syncDir(dir)
    } catch (error) { failure = error; throw error } finally {
      try { await io.rm(tmp, { force: true }) } catch (error) { if (!failure) throw error }
    }
  }
  // Like writeAtomic, but published with link(), which never replaces a file another writer put there first:
  // the loser gets EEXIST and reads the winner's bytes (as issue-bundle.mjs publishes a bundle).
  const writeExclusive = async (file, data, { mode = 0o600, parents = true } = {}) => {
    const dir = await prepare(file, parents)
    const tmp = `${file}.${crypto.randomUUID()}.tmp`
    let failure
    try {
      const handle = await io.open(tmp, 'wx', mode)
      await use(handle, async h => { await h.writeFile(data); await h.sync() })
      await io.link(tmp, file)
      await syncDir(dir)
    } catch (error) { failure = error; throw error } finally {
      try { await io.rm(tmp, { force: true }) } catch (error) { if (!failure) throw error }
    }
  }
  const appendDurable = async (file, data, { flag = 'a' } = {}) => {
    const dir = await prepare(file)
    const handle = await io.open(file, flag, 0o600)
    await use(handle, async h => { await h.writeFile(data); await h.sync() })
    await syncDir(dir)
  }
  return { writeAtomic, writeExclusive, appendDurable, syncDir }
}
export const { writeAtomic, writeExclusive, appendDurable, syncDir } = persistence()
/**
 * A file's contents through one handle opened O_NONBLOCK and checked to be a regular file before
 * anything is read: a FIFO or a device in a record's place never blocks the reader, it fails with
 * code ENOTREG. ENOENT, EACCES and the rest are thrown as fs throws them.
 */
export async function readRegularFile (file, encoding = null) {
  const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: 'ENOTREG' })
    return await handle.readFile(encoding ? { encoding } : undefined)
  } finally {
    await handle.close().catch(() => {})
  }
}
/** Why a JSON record's text cannot be read, in words. */
export const parseFault = (text) => text.trim() ? 'it is cut off or is not JSON' : 'it is empty'
/**
 * A JSON record that may be missing or broken: `{ record, unreadable }`. Only ENOENT is "there is none" (both null);
 * whatever else keeps an object from being read is `unreadable: { file, error }`, for the caller to report or refuse on.
 */
export async function readRecord (file) {
  const broken = (error) => ({ record: null, unreadable: { file, error } })
  let text
  try { text = await readRegularFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { record: null, unreadable: null }
    return broken(error.code === 'ENOTREG' ? 'it is not a regular file' : error.code ?? error.message)
  }
  try {
    const record = JSON.parse(text)
    return record && typeof record === 'object' ? { record, unreadable: null } : broken('it holds no record')
  } catch { return broken(parseFault(text)) }
}
export const writeJson = (file, value, options) => writeAtomic(file, JSON.stringify(value, null, 2) + '\n', options)
export const writeJsonExclusive = (file, value, options) => writeExclusive(file, JSON.stringify(value, null, 2) + '\n', options)
