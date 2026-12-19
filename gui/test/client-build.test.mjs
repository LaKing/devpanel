import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { text } from 'node:stream/consumers'
import { promisify } from 'node:util'

export const name = 'test client builds — separate formats, concurrent requests, cleanup'

// Run just the worker side of the real protocol without building Vite again.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--worker') {
  const { buildApp } = await import('./browser/build.mjs')
  const request = kind => buildApp(kind).then(r => r.file, error => error.message)
  console.log(JSON.stringify(await Promise.all(['jsdom', 'chromium', 'jsdom'].map(request))))
}

async function requests (disconnect) {
  const worker = fork(new URL(import.meta.url), ['--worker'], { silent: true, execArgv: [], timeout: 15000 })
  const sent = []
  const finished = Promise.all([once(worker, 'exit'), text(worker.stdout), text(worker.stderr)])
  worker.on('message', ({ clientBuild }) => {
    sent.push(clientBuild)
    if (sent.length !== 2) return
    if (disconnect) return worker.disconnect()
    worker.send({ clientBuild: 'chromium', error: 'build refused' })
    worker.send({ clientBuild: 'jsdom', file: 'app.js' })
  })
  const [[code, signal], output, errors] = await finished
  if (code !== 0) throw Error(`build client worker failed (${signal ?? code}): ${errors}`)
  return { sent, replies: JSON.parse(output) }
}

export default async function (t) {
  const result = await requests(false)
  t.eq('one request per format', result.sent.join(','), 'jsdom,chromium')
  t.eq('a failed build cannot answer a different format', result.replies.join(','), 'app.js,build refused,app.js')
  const lost = await requests(true)
  t.ok('disconnect settles every wait', lost.replies.length === 3 && lost.replies.every(s => s.includes('Lost the test runner')))

  // Use the real parent with a small stand-in compiler. Even a failed
  // compilation that wrote files must lose its private directory.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-build-proof-'))
  try {
    const entry = path.join(root, 'build.mjs')
    await fs.copyFile(new URL('./browser/build.mjs', import.meta.url), entry)
    await fs.writeFile(path.join(root, 'compile.mjs'), `
      import fs from 'node:fs/promises'
      import path from 'node:path'
      const [kind, dir] = process.argv.slice(2)
      await fs.writeFile(new URL(kind, import.meta.url), dir)
      await fs.writeFile(path.join(dir, kind === 'jsdom' ? 'app.js' : 'index.html'), 'test')
      process.send({ built: 'jsdom' })
    `)
    const main = path.join(root, 'parent.mjs')
    await fs.writeFile(main, `
      import { buildApp, cleanupBuild } from './build.mjs'
      try {
        const [js, other, bad] = await Promise.all([buildApp(), buildApp(), buildApp('chromium').catch(error => error.message)])
        console.log(JSON.stringify({ same: js === other, file: js.file, bad }))
      } finally { await cleanupBuild() }
    `)
    const { stdout } = await promisify(execFile)(process.execPath, [main], { timeout: 20000 })
    const { same, file, bad } = JSON.parse(stdout)
    t.ok('callers share the same finished output', same && path.basename(file) === 'app.js')
    t.ok('wrong compiler acknowledgement fails even with a file and exit zero', typeof bad === 'string' && bad.includes('chromium test build failed'))
    const dirs = await Promise.all(['jsdom', 'chromium'].map(kind => fs.readFile(path.join(root, kind), 'utf8')))
    t.ok('each compiler has a different output directory', dirs[0] !== dirs[1])
    for (const dir of dirs) t.eq('compiler output removed', await fs.stat(dir).then(() => null, error => error.code), 'ENOENT')
  } finally { await fs.rm(root, { recursive: true, force: true }) }
}
