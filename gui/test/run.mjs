#!/usr/bin/env node
/*
 * Test runner. No dependency, no framework.
 *
 *   npm test                 run every suite with a bounded worker pool
 *   npm test -- --jobs=1     run every suite in one process
 *   npm test -- regressions  run suites whose filename matches
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupSandboxes } from './helpers.mjs'
import { cleanupFixtures } from './fakes/fixture.mjs'
import { cleanupStages } from './browser/stage.mjs'
import { cleanupBuild } from './browser/build.mjs'
import { closeChromium } from './browser/chromium.mjs'
import { installTimeReport } from './time-report.mjs'
import { assignments, automaticJobs, parallelSuites } from './workers.mjs'

const worker = process.argv[2] === '--worker' && Boolean(process.send)
const jobsArg = process.argv.slice(2).find(a => a.startsWith('--jobs='))
const HERE = path.dirname(fileURLToPath(import.meta.url))
// runner.test.mjs points this at its fixture suites.
const SUITES = path.resolve(process.env.DEVPANEL_TEST_SUITES ?? HERE)
// `--sequential`: a measuring run, every section its own figures (time-report.mjs).
const sequential = process.argv.includes('--sequential')
const filter = process.argv.slice(2).find((a) => a !== '--sequential' && a !== '--worker' && a !== jobsArg) ?? ''
const full = !worker && !sequential && !filter && SUITES === HERE
const jobs = jobsArg ? Number(jobsArg.slice(7)) : full ? automaticJobs() : 1
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw Error('--jobs must be an integer from 1 to 16')
const files = (await fs.readdir(SUITES))
  .filter((f) => f.endsWith('.test.mjs'))
  .filter((f) => !filter || f.includes(filter))
  .sort()

if (!worker && !sequential && jobs > 1 && files.length > 1) {
  console.log(`Running ${files.length} suites on ${Math.min(jobs, files.length)} workers`)
  // Start the large end-to-end suites early. A late browser or reconcile
  // suite can otherwise keep the entire pool waiting on one process.
  const sizes = new Map(await Promise.all(files.map(async file =>
    [file, (await fs.stat(path.join(SUITES, file)).catch(() => null))?.size ?? 0])))
  process.exit(await parallelSuites(files.sort((a, b) => sizes.get(b) - sizes.get(a)), jobs, filter))
}
if (worker) process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'))

// The seat fence (fence.namespace: 1) mounts only a run's own paths; the
// suite's fake CLIs live in gui/test/fakes and write to temp files it does not
// mount. Suites that test the fence itself turn it back on, or call the
// adapters with a fence spec directly.
process.env.DEVPANEL_FENCE ??= 'off'
// No suite reads this host's own configuration (docs/host-config.md): not an
// inherited host-config directory, not the checkout's host-config/, and not the
// carried settings of a host move still pending in the checkout. The setting
// points at an empty directory of the run's own; a suite that tests host
// configuration names its fixture directory explicitly.
const os = await import('node:os')
const EMPTY_HOST_CONFIG = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-no-host-config-'))
process.env.DEVPANEL_HOST_CONFIG_DIR = EMPTY_HOST_CONFIG
// Nor the data root a host-config may be found in (DEVPANEL_DATA_ROOT): a suite
// that unsets the setting above must not find this host's there either.
process.env.DEVPANEL_DATA_ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-no-data-root-'))
// Nor the host's projects: the suites' projects root holds only the panel's own
// project, empty (the engine fixtures file their issues under it). A suite that
// needs other projects points DEVPANEL_PROJECTS_DIR at a fixture of its own.
const PROJECTS = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-projects-'))
await fs.mkdir(path.join(PROJECTS, 'devpanel-project'))
process.env.DEVPANEL_PROJECTS_DIR = PROJECTS

// Nor the host's test-drive slots: a suite that names no issue root would otherwise
// count against, and write into, the checkout's issues/ (runtime/drive-slots.mjs).
process.env.DEVPANEL_DRIVE_SLOTS_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-drive-slots-'))
// Nor its module locks (runtime/module-locks.mjs), shared across projects like the slots.
process.env.DEVPANEL_MODULE_LOCKS_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-module-locks-'))

/*
 * Temp directories the suites create are removed at the end of a run — which a
 * killed, timed-out or interrupted run never reaches; thousands accumulated in
 * /tmp. So: clean up on SIGINT/SIGTERM too, and sweep this user's own leftovers
 * with the suites' prefixes once they are a day old (no run is that long).
 */
const TEMP_PREFIXES = ['devpanel-', 'check-ws-', 'check-run-', 'check-proj-', 'ssh-cancel-', 'ssh-shim', 'sup-defaults', 'eng-adapter', 'precond-proj-']
async function sweepStaleTemps () {
  const tmp = os.tmpdir()
  const uid = process.getuid?.()
  const cutoff = Date.now() - 24 * 3600_000
  for (const name of await fs.readdir(tmp).catch(() => [])) {
    if (!TEMP_PREFIXES.some((p) => name.startsWith(p))) continue
    const full = path.join(tmp, name)
    const stat = await fs.lstat(full).catch(() => null)
    if (!stat?.isDirectory() || (uid !== undefined && stat.uid !== uid) || stat.mtimeMs > cutoff) continue
    await fs.rm(full, { recursive: true, force: true }).catch(() => {})
  }
}
const temporaryRoots = [EMPTY_HOST_CONFIG, PROJECTS, process.env.DEVPANEL_DATA_ROOT,
  process.env.DEVPANEL_DRIVE_SLOTS_DIR, process.env.DEVPANEL_MODULE_LOCKS_DIR]
const report = installTimeReport({ detail: Boolean(filter), sequential })
const c = { dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', off: '\x1b[0m' }

if (!worker || process.argv[4] === '--sweep') await sweepStaleTemps()
const cleanupAll = async () => {
  await closeChromium().catch(() => {})
  await cleanupStages().catch(() => {})
  await cleanupBuild().catch(() => {})
  await cleanupSandboxes().catch(() => {})
  await cleanupFixtures().catch(() => {})
  await Promise.all(temporaryRoots.map(dir => fs.rm(dir, { recursive: true, force: true }).catch(() => {})))
  report.cleanup()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { cleanupAll().finally(() => process.exit(130)) })

let passed = 0
const failures = []
const skipped = []

function context (file) {
  let section = ''
  const clock = report.sectionClock(file)
  return {
    section (name) { clock.section(name); section = name; console.log(`  ${c.dim}${name}${c.off}`) },
    overlapBegin: clock.overlapBegin,
    overlapEnd: clock.overlapEnd,
    afterSections: clock.afterSections,
    // The last section's time and the suite's own, however the suite ended.
    finish: clock.finish,
    ok (label, condition, detail = '') {
      const line = `${label}${detail ? ` ${c.dim}— ${detail}${c.off}` : ''}`
      if (condition) { passed++; console.log(`    ${c.green}✓${c.off} ${line}`) }
      else { failures.push(`${file} › ${section} › ${label}${detail ? ` — ${detail}` : ''}`); console.log(`    ${c.red}✗${c.off} ${line}`) }
    },
    eq (label, actual, expected) {
      const equal = Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected)
      this.ok(label, equal, equal ? '' : `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    },
    /**
     * Not checked, and not counted as checked.
     *
     * A skip that reports itself as a pass is worse than no test: it says the
     * thing was verified when nothing looked at it.
     */
    skip (label, reason = '') {
      skipped.push(`${file} › ${section} › ${label}${reason ? ` — ${reason}` : ''}`)
      console.log(`    ${c.yellow}○${c.off} ${label}${reason ? ` ${c.dim}— ${reason}${c.off}` : ''}`)
    }
  }
}

/*
 * An error nobody handles (a server's 'error' event, a stray rejection) would
 * otherwise end the process before cleanupAll() and the tally. It is the
 * running suite's failure: that suite is abandoned and the next one starts.
 * Outside a suite it is the run's own.
 */
let current = null
let abandon = null
const uncaught = (error) => {
  const message = `uncaught: ${error?.message ?? error}`
  if (!current) {
    // It may have ended the run's own top level, before the tally: never exit 0.
    process.exitCode = 1
    failures.push(`run › ${message}`)
    console.log(`    ${c.red}✗ ${message} outside a suite${c.off}`)
    return
  }
  failures.push(`${current} › threw › ${message}`)
  console.log(`    ${c.red}✗ suite threw${c.off} ${message}`)
  abandon?.()
}
process.on('uncaughtException', uncaught)
process.on('unhandledRejection', uncaught)

for await (const file of worker ? assignments() : files) {
  current = file
  const env = { ...process.env }
  await report.startProfile().catch((error) => console.log(`    no profile: ${error.message}`))
  const t = context(file)
  try {
    const mod = await import(path.join(SUITES, file))
    console.log(`\n${c.cyan}${mod.name ?? file}${c.off}`)
    await new Promise((resolve, reject) => {
      abandon = resolve
      Promise.resolve().then(() => mod.default(t)).then(resolve, reject)
    })
    // A rejection the suite left unawaited is reported only after its
    // microtasks drain; it is still this suite's.
    await new Promise((resolve) => setImmediate(resolve))
  } catch (error) {
    failures.push(`${file} › threw › ${error.message}`)
    console.log(`    ${c.red}✗ suite threw${c.off} ${error.message}`)
  } finally {
    await t.finish()
    // A real fixture server belongs to one suite. Drop its timers, sockets
    // and Git checkout before the next assignment, even after a thrown test.
    await cleanupStages()
    // The next suite on this worker is deliberately unpredictable. A fake
    // CLI, project root or control file may already have been deleted.
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env, env)
    current = abandon = null
  }
}

await cleanupAll()

if (worker) {
  await new Promise(resolve => process.send({ passed, failures, skipped }, resolve))
  process.exit(failures.length ? 1 : 0)
}
const tally = [`${passed} passed`, `${failures.length} failed`]
if (skipped.length) tally.push(`${skipped.length} skipped`)
console.log(`\n${tally.join(', ')}`)
for (const f of failures) console.log(`  ${c.red}✗${c.off} ${f}`)
for (const s of skipped) console.log(`  ${c.yellow}○${c.off} ${s}`)
process.exit(failures.length ? 1 : 0)
