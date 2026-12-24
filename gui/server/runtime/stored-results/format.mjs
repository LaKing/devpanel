// Stored selftest results: every word the panel knows of the framework's formats. Nothing else in the panel reads a
// field of a record, a set or an answer, so a format that changes is corrected here alone.
import { selftestEntries, selftestReport } from '../baseline-failures/selftest-report.mjs'

/*
 * The framework's documentation/incremental-selftests.md "Stored results" owns the formats: the option
 * (`--results=<file>`), the set, and the answer's two lines, `== <instance>/runtime/module.testresults` and one JSON
 * line, or `null`. A reused module is in neither list of the answer: the selftest report beside it marks each of its
 * tests. Reading is strict: what does not match is refused with a reason, and a refused answer proves nothing.
 */
export const SET_SCHEMA = 'module-testresults-set/v1'
export const RECORD_SCHEMA = 'module-testresults/v1'

/** The entry a tester reports for a filter without a test: it ran nothing, so it speaks neither of a pass nor of a reuse. */
const NO_TESTS = /\/no-selftests$/
const HEADER = /^== (\S*\/module\.testresults)$/
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isString = (v) => typeof v === 'string' && v.length > 0
const strip = (m) => m.replace(/\/+$/, '')

/** Why a value is no record the panel can use, or null. */
export function recordProblem (record) {
  if (!isObject(record)) return 'it is not a JSON object'
  if (record.schema !== RECORD_SCHEMA) return `its version is ${JSON.stringify(record.schema)}, not ${RECORD_SCHEMA}`
  if (!isString(record.module)) return 'it names no module'
  if (!isString(record.content)) return 'it states no content identity'
  if (!isObject(record.tests) || !Object.keys(record.tests).length) return 'it lists no passing tests'
  for (const [test, result] of Object.entries(record.tests)) {
    if (!test.trim() || !isObject(result) || result.result !== 'pass') return 'a stored test lacks a pass'
    if (!Array.isArray(result.threads) || !result.threads.length || !result.threads.every(isString)) return 'a stored test lacks its threads'
    if (result.ms != null && (!Number.isFinite(result.ms) || result.ms < 0)) return 'a stored test has an invalid duration'
  }
  return null
}

export const moduleOfRecord = (record) => strip(record.module)

/** The framework's identity of the module content a record describes: compared, never computed. */
export const identityOf = (record) => record.content

/** The figures a record states of its tests (`{ name: { threads, ms } }`); null for one it does not. */
export function figuresOf (record) {
  const tests = isObject(record?.tests) ? Object.values(record.tests) : null
  const sum = (value) => tests && tests.every((t) => Number.isFinite(value(t))) ? tests.reduce((n, t) => n + value(t), 0) : null
  return { tests: tests?.length ?? null, threadRuns: sum((t) => t?.threads?.length), durationMs: sum((t) => t?.ms) }
}

/** The set a drive is given: the records, unchanged. */
export const resultSet = (records) => JSON.stringify({ schema: SET_SCHEMA, records: Object.fromEntries(records.map((r) => [moduleOfRecord(r), r])) })

/**
 * A drive's answer, read off its test command's output: `{ state, reason?, records, failed, reused }`.
 *
 *   valid       `records` (passing, by module, the reused ones as they were supplied), `failed` ({ module, reason, test? })
 *               and `reused` (modules whose supplied record was taken, which the report must state test by test)
 *   null        the framework's own word that it has no results
 *   missing     no answer line, or nothing after it
 *   unreadable  anything else. Its well-formed `failed` entries of a known version are still given: a stated
 *               failure is evidence whatever is wrong beside it.
 */
export function readAnswer (stdout, supplied = []) {
  const none = { records: new Map(), failed: [], reused: new Set() }
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n')
  const at = lines.flatMap((l, i) => HEADER.test(l) ? [i] : [])
  if (!at.length) return { state: 'missing', reason: 'the test command printed no "== …/module.testresults" line', ...none }
  if (at.length > 1) return { state: 'unreadable', reason: `the test command printed ${at.length} "== …/module.testresults" lines`, ...none }
  const line = lines[at[0] + 1]
  if (!line?.trim()) return { state: 'missing', reason: 'nothing follows the "== …/module.testresults" line', ...none }
  let data
  try { data = JSON.parse(line) } catch (error) { return { state: 'unreadable', reason: `the results line is no JSON (${error.message})`, ...none } }
  if (data === null) return { state: 'null', ...none }
  if (!isObject(data)) return { state: 'unreadable', reason: 'the results line is not a JSON object', ...none }
  if (data.schema !== SET_SCHEMA) return { state: 'unreadable', reason: `the results are of version ${JSON.stringify(data.schema)}, not ${SET_SCHEMA}`, ...none }
  const entries = isObject(data.failed) ? Object.entries(data.failed) : []
  const usable = entries.filter(([module, reason]) => isString(module) && isString(reason))
  // "failed: <test>" names one test; more of them, or another reason, stay words.
  const failed = usable.map(([module, reason]) => ({ module: strip(module), reason, ...(/^failed: [^,\s]+$/.test(reason) ? { test: reason.slice(8) } : {}) }))
  const unreadable = (reason) => ({ state: 'unreadable', reason, ...none, failed })
  const extra = Object.keys(data).filter((k) => !['schema', 'records', 'failed'].includes(k))
  if (extra.length) return unreadable(`the results hold unknown fields: ${extra.join(', ')}`)
  if (!isObject(data.records) || !isObject(data.failed)) return unreadable('the results need records and failed as objects by module')
  if (usable.length !== entries.length) return unreadable('a failed entry names no module or no reason')
  const records = new Map()
  for (const [module, record] of Object.entries(data.records)) {
    const problem = recordProblem(record) ?? (moduleOfRecord(record) === strip(module) ? null : `it stands under ${module} and is of ${moduleOfRecord(record)}`)
    if (problem) return unreadable(`a returned record cannot be used: ${problem}`)
    if (records.has(strip(module))) return unreadable('the same module is listed twice in the answer')
    records.set(strip(module), record)
  }
  const bad = new Set(failed.map((f) => f.module))
  const both = [...records.keys()].find((m) => bad.has(m))
  if (both) return unreadable(`${both} is in records and in failed`)
  // What the report says of each module: a reuse is of the record this drive was given, and of nothing else.
  const rows = selftestEntries(selftestReport(stdout).report ?? null, { threads: true })
  if (rows.some(e => e.conflicting || (e.state === 'REUSED' && !e.module))) return unreadable('the report contains an ambiguous skip or reuse')
  const tests = rows.filter(e => e.module)
  const byModule = new Map()
  for (const e of tests) {
    const m = strip(e.module)
    if (!byModule.has(m)) byModule.set(m, [])
    byModule.get(m).push(e)
  }
  const said = new Set(tests.filter((e) => e.state === 'REUSED').map((e) => strip(e.module)))
  const given = new Map(supplied.map((r) => [moduleOfRecord(r), r]))
  for (const module of said) {
    if (!given.has(module)) return unreadable(`the report says ${module} was reused, and no record of it was supplied`)
    if (records.has(module) || bad.has(module)) return unreadable(`the report says ${module} was reused, and the results say it ran`)
  }
  // What explains a supplied record that is in neither list: the module has no test any more, or a test of it skipped
  // itself. A failure beside that skip, or a test of the record that the runner did not run, belongs in `failed`: an answer
  // without it is not believed. A skipped test the record does not hold is one no module drive plans (a heavy one).
  const explained = (module) => {
    const own = byModule.get(module) ?? []
    return own.some((e) => NO_TESTS.test(e.test)) || (own.some((e) => e.selfSkipped) &&
      !own.some((e) => e.state === 'FAIL' || (e.state === 'SKIP' && !e.selfSkipped && Object.hasOwn(given.get(module).tests, e.test))))
  }
  const reused = new Set()
  for (const [module, source] of given) {
    if (said.has(module)) { records.set(module, source); reused.add(module) }
    else if (!records.has(module) && !bad.has(module) && !explained(module)) return unreadable(`the results do not say what became of the record supplied for ${module}`)
  }
  // A record cannot stand in for its own evidence. A failed sibling may
  // still leave useful passes, but only of the tests the command reported.
  for (const [module, record] of records) {
    const problem = recordProblem(record)
    if (problem) return unreadable(module + ': ' + problem)
    const expected = reused.has(module) ? 'REUSED' : 'PASS'
    const skipped = (byModule.get(module) ?? []).find(e => e.state === 'SKIP' && Object.hasOwn(record.tests, e.test))
    if (skipped) return unreadable('the report skips ' + skipped.test + ', which the record of ' + module + ' states as passed')
    // No record holds a tree-wide test, so its skip is looked for here. The tester marks only one that the drive had to run.
    if (byModule.get(module)?.some(e => e.treeWide && e.state === 'SKIP')) return unreadable('a tree-wide test of ' + module + ' did not run, and the results state a pass of the module')
    const entries = (byModule.get(module) ?? []).filter(e => !e.suite && e.state !== 'SKIP')
    if (!entries.length || entries.some(e => e.state !== expected || (expected === 'REUSED' && !Object.hasOwn(record.tests, e.test)))) {
      return unreadable('the tests of ' + module + ' disagree with its ' + expected + ' evidence')
    }
    // A supplied record may cover extra tests (another application). A new
    // record must prove all its passes. Extra tree-wide tests can run too.
    if (expected === 'PASS') {
      const observed = new Map()
      for (const row of entries) {
        if (!observed.has(row.test)) observed.set(row.test, [])
        observed.get(row.test).push(row.thread)
      }
      for (const [test, pass] of Object.entries(record.tests)) {
        const threads = observed.get(test)
        if (!threads || JSON.stringify(threads.sort()) !== JSON.stringify([...pass.threads].sort())) {
          return unreadable('the report does not prove every stated thread of ' + module + ' test ' + test)
        }
      }
    }
  }
  // Only fully accounted failures can later be inherited. Preserve the
  // distinction between a list of failed tests and e.g. a missing test.
  const unaccounted = failed.filter(f => {
    const names = /^failed: ([^,\s]+(?:, [^,\s]+)*)$/.exec(f.reason)?.[1]?.split(', ')
    return !names || names.some(name => !byModule.get(f.module)?.some(e => e.test === name && e.state === 'FAIL'))
  })
  return { state: 'valid', records, failed, reused, ...(unaccounted.length ? { unaccounted: true } : {}) }
}
