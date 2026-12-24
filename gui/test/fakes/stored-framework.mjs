import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const sh = promisify(execFile)
const git = (dir, ...args) => sh('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args])

/*
 * A mock of the framework's stored-results interface (its documentation/incremental-selftests.md "Stored results"): the
 * selftest script at the path the configured templates name, a script for tests by name, and the pool's reader.
 * Each module `<c>/<m>` has one test, named by its `test-name` file, else `<m>/works`. It fails when the module
 * holds a `broken` file, or when any module holds `breaks/<m>`. `treewide` runs in every call.
 *
 * `control.json` outside the tree steers the answers: `answer` (valid | null | missing | version | mismatch | garbage |
 * silent | foreign: also a passed module that the tree does not hold), `hold` (a file whose presence keeps the script waiting; `holdWithout`: only in a tree without that file), `noModule` (the tester states no module),
 * `failureThreads` (report the same failure once on each named thread),
 * `passAlone` (tests that pass when run by name), `needsFile` (without it in the tree, no named test runs), `contents`/`dependencies`/`fail` for the reader.
 */
const COMMON = (control) => `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const CONTROL = ${JSON.stringify(control)}
const control = JSON.parse(fs.readFileSync(path.join(CONTROL, 'control.json'), 'utf8'))
const root = process.cwd()
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap((e) => e.name === 'testresults.json' ? [] : e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)])
const modules = () => fs.readdirSync(root).filter((c) => /^(@c|own-modules)$/.test(c)).flatMap((c) => fs.readdirSync(path.join(root, c)).map((m) => c + '/' + m)).filter((m) => fs.statSync(path.join(root, m)).isDirectory())
const identity = (m) => 'content-' + crypto.createHash('sha1').update(files(path.join(root, m)).map((f) => path.relative(root, f) + '\\0' + fs.readFileSync(f, 'utf8')).join('\\0')).digest('hex').slice(0, 12)
const testOf = (m) => { try { return fs.readFileSync(path.join(root, m, 'test-name'), 'utf8').trim() } catch { return m.split('/')[1] + '/works' } }
const broken = (m) => fs.existsSync(path.join(root, m, 'broken')) || modules().some((o) => fs.existsSync(path.join(root, o, 'breaks', m.split('/')[1])))
const entry = (m, fails) => ({ test: testOf(m), ...(control.noModule ? {} : { module: m }), ...(fails ? { error: 'assertion failed' } : {}) })
const log = (...words) => fs.appendFileSync(path.join(CONTROL, 'log'), words.join(' ') + '\\n')
const report = (tests) => console.log('== inst/runtime/selftest.report\\n' + JSON.stringify({ tests: tests.flatMap(t => { const threads = t.error ? control.failureThreads : t.skipped || t.reused || t.thread ? null : ['admin', 'worker']; return threads ? threads.map(thread => ({ ...t, thread })) : [t] }) }))
const hold = () => { while (control.hold && fs.existsSync(control.hold) && !(control.holdWithout && fs.existsSync(path.join(root, control.holdWithout)))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20) }
`

const SELFTEST = (control, results) => `#!/usr/bin/env node
${COMMON(control)}
const [instance, starter, ...rest] = process.argv.slice(2)
${results ? `const option = rest.find((a) => a.startsWith('--results='))
const given = option ? Object.values(JSON.parse(fs.readFileSync(option.slice(10), 'utf8')).records) : []` : `const option = null, given = []
if (rest.some((a) => a.startsWith('--'))) { console.error('unknown option'); process.exit(64) }`}
const named = rest.filter((a) => !a.startsWith('--'))
log(option ? 'results' : 'plain', given.map((r) => r.module).sort().join(',') || '-', ...named)
fs.writeFileSync(path.join(CONTROL, 'started'), named.join(' '))
hold()
const tests = control.noTreewide ? [] : [{ test: 'treewide', thread: 'admin' }, { test: 'treewide', thread: 'worker' }], records = {}, failed = {}
for (const m of named.filter((n) => fs.existsSync(path.join(root, n)) && /^(@c|own-modules)\\/./.test(n))) {
  const was = given.find((r) => r.module === m && r.content === identity(m))
  if (was) { tests.push(...Object.entries(was.tests).map(([test, t]) => ({ test, module: m, skipped: true, reason: 'reused: passed on the same content', reused: { verifiedAt: was.verifiedAt, ms: t.ms } }))); continue }
  const bad = broken(m)
  tests.push(entry(m, bad))
  if (bad) failed[m] = 'failed: ' + testOf(m)
  else records[m] = { schema: 'module-testresults/v1', module: m, content: identity(m), tests: { [testOf(m)]: { result: 'pass', threads: ['admin', 'worker'], ms: 1000 } }, verifiedAt: '2026-01-01T00:00:00.000Z' }
}
if (control.answer === 'foreign') {
  tests.push({ test: 'x/works', module: '@app/x' })
  records['@app/x'] = { schema: 'module-testresults/v1', module: '@app/x', content: 'content-app', tests: { 'x/works': { result: 'pass', threads: ['admin', 'worker'], ms: 1000 } }, verifiedAt: '2026-01-01T00:00:00.000Z' }
}
report(tests)
const set = (more) => JSON.stringify({ schema: 'module-testresults-set/v1', records, failed, ...more })
const line = { valid: set({}), mismatch: set({ records: Object.fromEntries(Object.entries(records).map(([m, r]) => [m, { ...r, content: 'other-input' }])) }), null: 'null', version: set({ schema: 'module-testresults-set/v9' }), garbage: '{oops', silent: set({ records: {}, failed: {} }), foreign: set({}) }[control.answer ?? 'valid']
if (option && line) console.log('== inst/runtime/module.testresults\\n' + line)
process.exit(Object.keys(failed).length ? 1 : 0)
`

const NAMED = (control) => `#!/usr/bin/env node
${COMMON(control)}
const names = process.argv.slice(2)
log('named', ...names)
fs.writeFileSync(path.join(CONTROL, 'started'), names.join(' '))
hold()
const known = control.needsFile && !fs.existsSync(path.join(root, control.needsFile)) ? [] : modules().filter((m) => names.includes(testOf(m)))
const tests = known.map((m) => entry(m, broken(m) && !(control.passAlone ?? []).includes(testOf(m))))
report(tests)
process.exit(tests.some((t) => t.error) ? 1 : 0)
`

const READER = (control) => `#!/usr/bin/env node
${COMMON(control)}
if (control.fail) { console.error('the reader broke'); process.exit(3) }
const sub = modules().flatMap((m) => { try { return [{ module: m, hook: 'h', parameters: fs.readFileSync(path.join(root, m, 'hook.params'), 'utf8').trim() }] } catch { return [] } })
const dec = modules().flatMap((m) => { try { return [{ module: m, hook: 'h', signature: fs.readFileSync(path.join(root, m, 'hook.sig'), 'utf8').trim() }] } catch { return [] } })
console.log(JSON.stringify({ declarations: dec, subscribers: sub,
  ...(control.dependencies === undefined ? {} : { dependencies: control.dependencies }),
  ...(control.contents === false ? {} : { contents: modules().map((m) => ({ module: m, identity: identity(m) })) }) }))
`

/** The framework's files in `tree`, steered by a new control directory: `{ dir, set, log, started, clear }`. */
export async function installFramework (tree, { results = true } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stored-framework-')))
  const tooling = path.join(tree, '@boilerplate/tooling')
  await fs.mkdir(tooling, { recursive: true })
  for (const [file, text] of [['stage-module-selftest.sh', SELFTEST(dir, results)], ['named-selftests.sh', NAMED(dir)], ['module-scope.mjs', READER(dir)]]) await fs.writeFile(path.join(tooling, file), text, { mode: 0o755 })
  // The scripts are CommonJS whatever package the tree sits in.
  await fs.writeFile(path.join(tooling, 'package.json'), '{"type":"commonjs"}\n')
  await fs.rename(path.join(tooling, 'module-scope.mjs'), path.join(tooling, 'module-scope.sh'))
  const set = (control = {}) => fs.writeFile(path.join(dir, 'control.json'), JSON.stringify(control))
  await set()
  return {
    dir, set,
    hold: async (control = {}) => { await fs.writeFile(path.join(dir, 'hold'), ''); await fs.rm(path.join(dir, 'started'), { force: true }); await set({ ...control, hold: path.join(dir, 'hold') }) },
    go: () => fs.rm(path.join(dir, 'hold'), { force: true }),
    started: async () => fs.readFile(path.join(dir, 'started'), 'utf8').then(() => true, () => false),
    log: async () => (await fs.readFile(path.join(dir, 'log'), 'utf8').catch(() => '')).split('\n').filter(Boolean),
    clear: () => fs.rm(path.join(dir, 'log'), { force: true }),
    remove: () => fs.rm(dir, { recursive: true, force: true })
  }
}

/** A module's identity as the mock framework computes it, for a record a person's command would have written. */
export async function identityIn (tree, module) {
  const { createHash } = await import('node:crypto')
  const files = async (d) => (await Promise.all((await fs.readdir(d, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1).map((e) => e.name === 'testresults.json' ? [] : e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]))).flat()
  const parts = []
  for (const f of await files(path.join(tree, module))) parts.push(`${path.relative(tree, f)}\0${await fs.readFile(f, 'utf8')}`)
  return 'content-' + createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 12)
}

export const recordOf = (module, content, extra = {}) => ({ schema: 'module-testresults/v1', module, content, tests: { [`${module.split('/')[1]}/works`]: { result: 'pass', threads: ['admin', 'worker'], ms: 1000 } }, verifiedAt: '2026-01-01T00:00:00.000Z', ...extra })

/** Modules written into a tree: `{ '@c/a': { 'x.mjs': '1' } }`, and the ignore rule the live source has. */
export async function writeModules (tree, modules) {
  for (const [module, files] of Object.entries(modules)) {
    for (const [name, text] of Object.entries({ 'index.mjs': `// ${module}\n`, ...files })) {
      const file = path.join(tree, module, name)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, text)
    }
  }
  await fs.writeFile(path.join(tree, '.gitignore'), 'testresults.json\n')
}

export async function commitAll (tree, message = 'modules') {
  await git(tree, 'add', '-A')
  await git(tree, 'commit', '-qm', message)
}

/** The modules tier on these scripts, in the form the projects configure; `over` replaces slots. */
export const storedTier = (over = {}) => ({ kind: 'local', retryFailed: 0, modules: {
  collections: ['@c'], timing: 'approved',
  lint: { id: 'lint', run: 'ls {{files}}' }, load: { id: 'load', run: 'true' }, restart: { id: 'restart', run: 'true' }, ready: { id: 'ready', run: 'true' },
  test: { id: 'module-selftest', run: '@boilerplate/tooling/stage-module-selftest.sh /inst AppOne {{filters}}', report: 'selftest', timeoutSeconds: 60 },
  targeted: { test: '@boilerplate/tooling/named-selftests.sh {{tests}}' },
  ...over
} })
