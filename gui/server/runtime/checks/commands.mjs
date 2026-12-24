// Running a target's commands and judging them: one command with its live output and logs, a local command set
// inside the seat fence, and a command that reports itself unavailable.
import { commandTimeoutSeconds } from '../remote-check-process.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '../process.mjs'
import { exitedOnItsOwn } from '../modules-tier.mjs'
import { instanceStep } from '../dependency-sync.mjs'
import { CREATE_ID } from '../instance-drive.mjs'
import { stageInputs } from '../instance-inputs.mjs'
import { LOCAL_HOST } from '../stage-instances.mjs'
import { fencePolicy } from '../confinement-policy.mjs'
import { applyFence, PANEL_ROOT } from '../../../../harness/fence.mjs'
import { childEnvironment } from '../../../../harness/shared.mjs'
import { skipReason } from './run-checks.mjs'
import { NL, sha256 } from './basics.mjs'
import { runBusy } from './stage-instance.mjs'
import { commandResources } from '../drive-resources.mjs'

export async function runCommandSet ({ commands, result, signal, run, afterStep = null }) {
  let failed = false
  for (const command of commands ?? []) {
    if (signal?.aborted) break
    const reason = skipReason(command, result.commands, failed)
    if (reason) {
      (result.skipped ??= []).push({ id: command.id, required: command.required !== false, reason })
      if (command.required !== false) failed = true
      continue
    }
    const record = await run(command)
    result.commands.push(record)
    if (!failed && !signal?.aborted) afterStep?.(record)
    // A test of an instance that is up (`ownFailureContinues`, modules-tier.mjs) that exits non-zero
    // on its own answers for itself alone: the remaining tests still run, and judge() reads them all.
    // A timeout, a signal or ssh's own exit leaves the instance in doubt and stops the rest as ever.
    if (!record.passed && command.required !== false && !(command.ownFailureContinues === true && exitedOnItsOwn(record))) failed = true
  }
}

export function judge (result) {
  const required = result.commands.filter((c) => c.required !== false)
  // A required command skipped behind an optional service is not a pass.
  result.result = required.every((c) => c.passed) && !(result.skipped ?? []).some((s) => s.required) ? 'passed' : 'failed'
}

/*
 * A command declaring `reportsUnavailable` may say that the drive cannot be made
 * (a pinned snapshot it cannot obtain): it exits non-zero with a line
 * `devpanel-unavailable: <reason>`. Nothing is then proven about the candidate.
 * The line means nothing from any other command, on a pass, or when the engine
 * ended the command: output alone never turns a failure into this.
 */
const UNAVAILABLE_LINE = 'devpanel-unavailable: '

function reportedReason (out) {
  const said = [out.stderr, out.stdout].flatMap((text) => text.split(NL)).map((l) => l.trimEnd()).filter((l) => l.startsWith(UNAVAILABLE_LINE)).at(-1)
  return said?.slice(UNAVAILABLE_LINE.length).trim().slice(0, 1000) || null
}

/** The drive's result when a command reported: unavailable with the reason, unless another required command failed. */
export function settleReported (result, target) {
  const reported = result.commands.find((c) => c.unavailable)
  if (!reported) return
  const finalizers = new Set((target.finallyCommands ?? []).map((c) => c.id))
  if (result.commands.some((c) => !finalizers.has(c.id) && c.required !== false && !c.passed && !c.unavailable)) return
  result.result = 'unavailable'
  result.error = `${reported.id} reported the drive cannot be made: ${reported.unavailable}${result.error ? `; ${result.error}` : ''}`
}

/**
 * The local check fence (0e): the candidate's commands run inside the seat
 * fence (harness/fence.mjs) — the rebuilt candidate writable, the declared
 * toolchain paths bound, everything else of this host (other projects, the
 * home, the panel's token and runs) absent — with an allow-listed
 * environment. A fence that cannot be proved does not run candidate code on
 * this host: the check is `unavailable` with the reason (audit I5), unless the
 * operator's DEVPANEL_FENCE_UNPROVED=run says to run it unconfined, labelled;
 * DEVPANEL_FENCE=off turns the fence off altogether. A host without the fence
 * (macOS) runs them unconfined only under the install's opt-in, and refuses
 * them otherwise (confinement-policy.mjs).
 */
async function localFence ({ target, cwd, signal, platform }) {
  const policy = fencePolicy({ platform })
  if (policy.mode === 'off') return { level: 'local-unconfined', reason: 'the fence is switched off (DEVPANEL_FENCE=off)', wrap: null }
  if (policy.mode === 'unfenced') return { level: 'local-unconfined', reason: policy.reason, wrap: null }
  if (policy.mode === 'refused') return { level: 'local-refused', reason: policy.reason, wrap: null, refused: true }
  const confinement = target.confinement ?? {}
  const home = os.homedir()
  const inHome = (p) => p === home || p.startsWith(home + '/')
  const manifest = {
    homeBinds: [...(confinement.readOnly ?? []).filter(inHome).map((p) => ({ path: p, writable: false })), ...(confinement.writable ?? []).filter(inHome).map((p) => ({ path: p, writable: true }))],
    readOnly: (confinement.readOnly ?? []).filter((p) => !inHome(p)),
    writable: (confinement.writable ?? []).filter((p) => !inHome(p))
  }
  const fence = await applyFence({ spec: { cwd, writable: [cwd], readOnly: [], entries: [], panelRoot: PANEL_ROOT }, manifest, command: '/bin/sh', signal })
  if (fence.applied) return { level: 'local-enforced', proof: fence.proof, wrap: fence.wrap }
  if (process.env.DEVPANEL_FENCE_UNPROVED === 'run') return { level: 'local-unconfined', reason: fence.reason, wrap: null }
  return { level: 'local-refused', reason: fence.reason, wrap: null, refused: true }
}

export async function runCommandsLocally ({ target, cwd, dir, result, clock, signal, platform, runId = null, onDriveWait = null, afterStep = null, stored = null }) {
  const { wrap, refused = false, ...confinement } = await localFence({ target, cwd, signal, platform })
  result.confinement = confinement
  if (refused) {
    result.error = `the check fence ${platform.bubblewrap ? 'could not be proved' : 'does not exist on this host'}, so no candidate command ran on this host: ${confinement.reason}`
    result.result = 'unavailable'
    return
  }
  // Inside the fence /tmp is private; a TMPDIR naming a host path would not exist.
  const env = { ...childEnvironment('none'), HOME: os.homedir(), ...(wrap ? { TMPDIR: '/tmp' } : {}), ...(runId ? { DEVPANEL_RUN_ID: runId } : {}) }
  const spawn = c => ({ ...(wrap ? wrap('/bin/sh', ['-c', c.run]) : { command: '/bin/sh', args: ['-c', c.run] }), env })
  const once = (c) => runOne({ command: c, cwd, dir, clock, signal, spawn })
  // Inside the fence only the candidate is there to read: the stored results lie in it while its test command runs.
  // Commands before it may have written there, so its name is one they cannot know, and it is made new (no link is followed).
  let storedFile = null
  const put = async (text) => {
    const file = path.join(cwd, `.devpanel-results-${crypto.randomUUID()}.json`)
    await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' })
    return (storedFile = file)
  }
  const test = (c) => stored?.covers(c) ? stored.run(c, once, put) : once(c)
  try {
    await runCommandSet({ commands: target.commands, result, signal, afterStep, run: (command) => instanceStep(command, (c) => runBusy(c, () => test(c), { clock, signal, onWait: onDriveWait, host: LOCAL_HOST, dir: result.dir }), { target, result, clock, onWait: onDriveWait, host: LOCAL_HOST, signal }) })
  } finally {
    if (storedFile) await fs.rm(storedFile, { force: true }).catch(() => {})
    for (const command of target.finallyCommands ?? []) result.commands.push(await runOne({ command, cwd, dir, clock, spawn }))
  }
  judge(result)
  settleReported(result, target)
  if (signal?.aborted) { result.error = 'cancelled'; result.result = 'unavailable' }
}

export async function externalise (materialized, dir) {
  const text = JSON.stringify(materialized.remoteEntries)
  await fs.writeFile(path.join(dir, 'remote-entries.json'), text)
  materialized.remoteEntryCount = materialized.remoteEntries.length
  materialized.remoteEntriesFile = 'remote-entries.json'
  materialized.remoteEntriesSha256 = sha256(text)
  delete materialized.remoteEntries
}

/** One command, with its log on disk and its outcome in the record. */
/*
 * The test-result lines of a command's whole output, for reviewers: a selftest
 * or browser-check report inside a test drive is usually a non-gating collector
 * whose PASS/FAIL lines are the only evidence for an acceptance criterion, and
 * they sit far past the 2000-character stdout head. Seats cannot read the log
 * files (outside every allowed root), so without this extract a run closes on
 * discretion or ends closure-conditions-unmet. Generic on
 * purpose: line-leading PASS/FAIL/SKIP/ok/not ok/check marks and "N passed"
 * style totals, bounded in count and width; the full log stays beside it.
 */
const RESULT_LINE = /^\s*(?:PASS|FAIL|SKIP|XFAIL|ERROR|ok|not ok|[✓✔✗✘×]|\d+ (?:passed|failed|skipped|tests?|failures?|errors?)\b)/

export function resultLines (text, { maxLines = 200, maxWidth = 300 } = {}) {
  const lines = text.split(/\r?\n/).filter((l) => RESULT_LINE.test(l))
  if (!lines.length) return null
  return { lines: lines.slice(0, maxLines).map((l) => l.trimEnd().slice(0, maxWidth)), total: lines.length, truncated: Math.max(0, lines.length - maxLines) }
}

export async function runOne ({ command, cwd, dir, clock, signal, spawn }) {
  const started = clock.now()
  const log = path.join(dir, `${command.id}.log`)
  const timeoutMs = commandTimeoutSeconds(command) * 1000
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const record = { id: command.id, ...(command.kind ? { kind: command.kind } : {}), run: command.run, required: command.required !== false, ...(command.kind === 'candidate' && command.service === true && command.startedMarker ? { startedMarker: command.startedMarker } : {}), exitCode: null, signal: null, timedOut: false, durationMs: null, log: path.basename(log), passed: false }
  record.startedAt = new Date(started).toISOString()
  // What the command prints, as it prints it: `<id>.live`, for a person watching a drive that takes twenty minutes
  // (the Full verification page tails it, verification-output.mjs). The log and the stdout file below, written when
  // the command has ended, stay the evidence; the live copy is best effort, appended in arrival order, and removed
  // once they exist. A drive cut by a crash leaves it behind as the only output there is.
  const live = path.join(dir, `${command.id}.live`)
  let appending = fs.writeFile(live, `$ ${command.run}${NL}${NL}`).catch(() => {})
  const onOutput = (_stream, chunk) => { appending = appending.then(() => fs.appendFile(live, chunk)).catch(() => {}) }
  try {
    const { command: cmd, args, remoteTimeout, env } = spawn(command)
    const out = await runProcess({ command: cmd, args, cwd: cwd ?? undefined, signal: combined, maxBuffer: 16 * 1024 * 1024, observe: { onOutput }, ...(env ? { env } : {}) })
    await fs.writeFile(log, `$ ${command.run}${NL}${NL}${out.stdout}${out.stderr ? `${NL}--- stderr ---${NL}${out.stderr}` : ''}${NL}--- exit ${out.code ?? out.signal} in ${clock.now() - started} ms${out.cancelled ? ' (terminated)' : ''} ---${NL}`, 'utf8')
    record.exitCode = out.code
    record.signal = out.signal
    record.timedOut = (out.cancelled && timeout.aborted && !(signal?.aborted)) || (remoteTimeout === true && out.code === 124)
    record.passed = out.code === 0 && !out.cancelled
    const measured = commandResources(record, out)
    if (measured.gcProfileMaxMs != null) record.gcProfileMaxMs = measured.gcProfileMaxMs
    if (measured.instance) record.instanceMemory = measured.instance
    if (command.reportsUnavailable === true && command.required !== false && !record.passed && !record.timedOut && !out.cancelled && out.code !== null) {
      const reason = reportedReason(out)
      if (reason) record.unavailable = reason
    }
    // An exit the command's declaration reads as "this drive cannot be made" (`unavailableExitCodes`:
    // a stage instance that cannot be created from this candidate), with what the command said of it.
    if (command.unavailableExitCodes?.includes(out.code) && !out.cancelled) {
      record.unavailable = `${command.unavailableReason ?? 'the command reported that the drive cannot be made'} (exit ${out.code})${out.stderr.trim() ? `: ${out.stderr.trim().slice(-600)}` : ''}`
    }
    // Check commands are not reaped: the record says no scan was made, which
    // is not the same as a scan that found nothing.
    record.descendants = out.leftovers?.scan ?? null
    // Bounded excerpts for reviewers (checkSummary passes them on): a command's
    // own digest leads its stdout; failures usually end its stderr. The whole
    // output stays in the log beside it.
    if (command.id === CREATE_ID) {
      const inputs = stageInputs(out.stdout)
      if (inputs) record.stageInputs = inputs
    }
    record.stdout = out.stdout.slice(0, 2000)
    await fs.writeFile(path.join(dir, `${command.id}.stdout`), out.stdout, 'utf8')
    record.stderr = out.stderr.slice(-1000)
    const results = resultLines(`${out.stdout}${NL}${out.stderr}`)
    if (results) record.results = results
  } catch (error) {
    await fs.writeFile(log, `$ ${command.run}${NL}${NL}could not run: ${error.message}${NL}`, 'utf8')
  }
  await appending
  await fs.rm(live, { force: true }).catch(() => {})
  record.durationMs = clock.now() - started
  return record
}
