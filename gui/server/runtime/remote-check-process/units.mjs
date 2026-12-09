// Remote check process: shell quoting and the names of a drive's transient units and control directory.
import crypto from 'node:crypto'

export const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

export const bash = script => `bash -c ${quote(script)}`

export const manager = 'manager=(); if [[ $(id -u) != 0 ]]; then manager=(--user); fi'

/** The engine's name for a remote command's transient unit. */
export const unitName = (remoteDir, id) => 'devpanel-check-' + crypto.createHash('sha256').update(remoteDir + '\0' + id).digest('hex').slice(0, 24)

/** Where the engine's bookkeeping lives: beside the candidate, never inside it (R8-4). */
export const controlDir = (remoteDir) => `${remoteDir}.control`

/** `DEVPANEL_UNIT_<ID>` for every candidate command, so other commands can name its unit. */
export const unitVariable = (id) => 'DEVPANEL_UNIT_' + String(id).toUpperCase().replace(/[^A-Z0-9]/g, '_')
