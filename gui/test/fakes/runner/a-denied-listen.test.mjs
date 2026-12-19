import net from 'node:net'

import { sandbox } from '../../helpers.mjs'

export const name = 'fixture: a listen the host denies, awaited without an error handler'

export default async function (t) {
  console.log(`SANDBOX ${await sandbox()}`)
  t.ok('before the listen', true)
  const server = net.createServer()
  const socket = process.env.DENIED_SOCKET
  process.env.DENIED_SOCKET = 'leaked'
  process.env.DEVPANEL_TEST_LEAK = 'leaked'
  await new Promise((resolve) => server.listen(socket, resolve))
  t.ok('never reached', true)
}
