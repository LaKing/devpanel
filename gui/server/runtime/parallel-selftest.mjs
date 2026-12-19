import fs from 'node:fs/promises'
import path from 'node:path'
import { instanceCap, destroyInstance } from './stage-instances.mjs'
import { confirmedRemoval, cycleInstanceName, spareRefusal } from './instance-drive.mjs'
import { sameStageInputs } from './instance-inputs.mjs'
import { instanceCycleTarget } from './full-verification-drive.mjs'
import { resultLines } from './checks.mjs'
import { joinPartitions, readPart } from './selftest-partitions.mjs'
import { copyBrowserOutput } from './parallel-browser.mjs'
import { exitedOnItsOwn } from './modules-tier.mjs'

// Keep the ordinary full-suite command as the comparison key. Raw commands,
// output, inventories and instance identities remain available for diagnosis.
function partitionTarget (target, id, part, { reuse = false, browserId } = {}) {
  const commands = target.commands.filter(c => {
    if (c.id === browserId) return part === 'others'
    return !reuse || c.id === id
  })
    .map(c => c.id === id ? { ...c, run: c.run + ' --partition=' + part } : c)
  return { ...target, commands }
}

function afterServices (commands, suite, expected) {
  const matches = commands.filter(c => c.id === expected.id)
  const browser = matches[0]
  if (matches.length !== 1 || commands.indexOf(browser) <= commands.indexOf(suite) || browser.run !== expected.run ||
      (browser.passed === true ? browser.exitCode !== 0 || browser.timedOut || browser.signal || browser.unavailable
        : browser.passed !== false || !exitedOnItsOwn(browser))) {
    throw new Error('incomplete browser command after service selftests')
  }
  return browser
}

async function partEvidence ({ runDir, baseCommit }, check, target, id, fresh, browserId) {
  const instance = check?.stageInstance
  const commands = check?.commands ?? []
  const command = commands.find(c => c.id === id)
  const browser = browserId && afterServices(commands, command, target.commands.find(c => c.id === browserId))
  const requires = (target.finallyCommands ?? []).filter(c => c.required !== false)
  if (!command || commands.filter(c => c.id === id).length !== 1 || command.run !== target.commands.find(c => c.id === id)?.run ||
      !check.treeIdentity || check.baseCommit !== baseCommit ||
      instance?.state !== 'live' || instance.name !== target.stageInstance.name || instance.root !== target.stageInstance.root ||
      instance.fresh !== fresh || instance.destroyed || check.result !== (command.passed && (!browser || browser.passed) ? 'passed' : 'failed') ||
      check.skipped?.some(c => c.required !== false) || check.commands.some(c => c.id !== id && c !== browser && c.required !== false && !c.passed) ||
      requires.some(c => !check.commands.some(r => r.id === c.id && r.passed))) {
    throw new Error(check?.error ?? 'selftest instance did not complete its commands on the expected snapshot')
  }
  const file = path.join(runDir, check.dir, id + '.stdout')
  return { instance, command, browser, file, text: await fs.readFile(file, 'utf8') }
}

// Readiness often ends at different times. Count the union of actual test
// intervals, without adding a gap for acquiring or reusing an instance.
function commandTime (a, b, busy) {
  const x = Date.parse(a.startedAt), y = Date.parse(b.startedAt)
  const sum = a.durationMs + b.durationMs
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { durationMs: busy ? sum : Math.max(a.durationMs, b.durationMs) }
  const overlap = Math.max(0, Math.min(x + a.durationMs, y + b.durationMs) - Math.max(x, y))
  return { startedAt: x < y ? a.startedAt : b.startedAt, durationMs: busy ? sum : sum - overlap }
}

async function combine (args, { primary, workerTarget, secondary, otherTarget, busy, elapsed, id, browserId }) {
  const a = await partEvidence(args, primary, workerTarget, id, true)
  const b = await partEvidence(args, secondary, otherTarget, id, !busy, browserId)
  if (primary.treeIdentity !== secondary.treeIdentity || !a.instance.host || a.instance.host !== b.instance.host || args.signal?.aborted) {
    throw new Error('selftest instances cannot prove the same snapshot and host or the drive was cancelled')
  }
  if (!busy && !sameStageInputs(primary, secondary)) throw new Error('selftest instances do not prove the same base release and golden copy')
  const { text, count, failed, threads } = joinPartitions(a, b)
  const dir = path.dirname(a.file)
  // Keep the originals in the directory whose checksums the next cycle verifies.
  await fs.copyFile(a.file, path.join(dir, id + '.worker.partition'))
  await fs.copyFile(b.file, path.join(dir, id + '.others.partition'))
  const passed = !failed.length
  const command = {
    ...a.command, run: args.target.commands.find(c => c.id === id).run, passed, exitCode: passed ? 0 : 1,
    ...commandTime(a.command, b.command, busy),
    stdout: text.slice(0, 2000), stderr: [a.command.stderr, b.command.stderr].filter(Boolean).join('\n').slice(-1000),
    results: resultLines(text), partitions: ['worker', 'others']
  }
  const partitions = {
    count, threads, failed, mode: busy ? 'serial' : 'parallel',
    worker: { name: a.instance.name, dir: primary.dir, command: a.command },
    others: { name: b.instance.name, dir: secondary.dir, command: b.command }
  }
  const browser = b.browser
  const browserFailed = browser?.passed === false
  const commands = primary.commands.map(c => c.id === id ? command : c)
  if (browser) {
    if (primary.commands.some(c => c.id === browserId)) throw new Error('duplicate browser command on worker')
    await copyBrowserOutput(args.runDir, secondary.dir, primary.dir, browser)
    commands.splice(commands.indexOf(command) + 1, 0, browser)
  }
  await fs.writeFile(a.file, text)
  return {
    ...primary, durationMs: elapsed, result: passed && !browserFailed ? 'passed' : 'failed',
    error: [primary.error, secondary.error, browserFailed && 'browser checks failed after service selftests'].filter(Boolean).join(' / ') || null,
    commands, partitions, otherSelftests: secondary,
    ...(browserFailed ? { browserFailure: true } : {}),
    ...(browser ? { browserDrive: { afterServices: true, dir: secondary.dir, stageInstance: b.instance,
      result: browser.passed ? 'passed' : 'failed', durationMs: browser.durationMs } } : {})
  }
}

// Wrap the raw drive inside the browser scheduler. Only the suite branch can
// request a spare slot. With no separate browser slot, the other services
// run the browser last, just like a single-instance full suite.
export function parallelSelftestDrive ({ infra, cycleId, project, drive, remove = destroyInstance }) {
  const suite = infra.testDrive.modules.instance.fullSuite
  if (!suite?.parallelSelftest || process.env.DEVPANEL_SERIAL_VERIFICATION === '1') return drive
  const id = suite.test.id
  const sibling = instanceCycleTarget(infra, cycleInstanceName(cycleId, project + '/selftest-others'))
  const browserId = !suite.parallelBrowser ? suite.browser?.id : null
  if (instanceCap(sibling.stageInstance) < (suite.parallelBrowser ? 3 : 2)) return drive
  const startOnce = { ...sibling.stageInstance.start }
  delete startOnce.busyExitCodes
  const other = partitionTarget({
    ...sibling, commands: sibling.commands.filter(c => !suite.parallelBrowser || c.id !== suite.browser.id),
    stageInstance: { ...sibling.stageInstance, tryOnly: true, start: startOnce }
  }, id, 'others')

  return async args => {
    const { target, signal, clock, onInstanceHeld } = args
    // A snapshot predating the protocol still gets the complete old command.
    if (!args.base || args.revision != null || !target.commands.some(c => c.id === id) ||
        target.commands.some(c => c.id === suite.browser?.id) !== Boolean(browserId) || target.stageInstance.name === sibling.stageInstance.name ||
        (suite.browser && cycleInstanceName(cycleId, project + '/browser') === sibling.stageInstance.name) ||
        !(await fs.lstat(path.join(args.workspacePath, '@boilerplate/tooling/stage-selftest-partition.mjs')).catch(() => null))?.isFile()) return drive(args)
    const start = clock.now()
    const workerTarget = partitionTarget(target, id, 'worker', { browserId })
    let pending, primary, outcome, otherReady, workerCleanup
    let otherFinished = false
    const launch = owner => {
      if (signal?.aborted || pending) return
      // Let the service drive claim its slot before the cycle wakes private
      // checks. Otherwise a waiting check can force an entire serial fallback.
      // Pass the primary owner through to the browser or to the cycle gate.
      let notified = false
      const admit = () => {
        if (notified || signal?.aborted) return
        notified = true
        onInstanceHeld?.(owner)
      }
      pending = Promise.resolve().then(async () => {
        const value = await drive({
          ...args, dirName: args.dirName + '-others', target: other, onInstanceHeld: admit, onDriveWait: null,
          onInstanceReady: browserId ? ready => { otherReady = ready } : null
        })
        if (value.instancePoolFull) admit()
        return value
      }).finally(() => { otherFinished = true }).then(async value => {
        // Only a failed test can need its own instance again. Read the
        // evidence before releasing a green sibling. The join rechecks the
        // files against the worker's plan when that longer drive finishes.
        if (value?.result !== 'passed' || signal?.aborted) return { value }
        try {
          const evidence = await partEvidence(args, value, other, id, true, browserId)
          if (!owner?.host || evidence.instance.host !== owner.host) throw new Error('selftest host changed')
          readPart(evidence, 'others')
          const removed = await remove(evidence.instance.name, { reason: 'selftests-passed', clock, runId: args.runId })
          return { value, removed }
        } catch (error) { return { value, error } }
      }, error => ({ error }))
    }
    try {
      // The worker normally finishes last. Three simultaneous cold frontends can
      // exhaust the readiness budget before any tests even start. Give the
      // worker its own boot, then start both shorter drives beside its tests.
      const admission = suite.parallelBrowser && suite.browser
        ? { onInstanceHeld: null, onInstanceReady: launch }
        : { onInstanceHeld: launch }
      primary = await drive({ ...args, target: workerTarget, ...admission })
      // When the browser runs after the services, the worker can finish much
      // sooner. A ready sibling can no longer refuse its slot. Until then keep
      // the worker for serial fallback. Never release a failed worker.
      if (otherReady && !otherFinished && primary?.result === 'passed' && !signal?.aborted) {
        try {
          const a = await partEvidence(args, primary, workerTarget, id, true)
          readPart(a, 'worker')
          if (!a.instance.host || otherReady.host !== a.instance.host || otherReady.name !== other.stageInstance.name ||
              otherReady.root !== path.dirname(other.stageInstance.root)) throw new Error('unexpected service instance at readiness')
          if (!otherFinished && !signal?.aborted) {
            const removed = await remove(a.instance.name, { reason: 'selftests-passed', clock, runId: args.runId })
            workerCleanup = { removed }
          }
        } catch (error) { workerCleanup = { error } }
      }
    } finally {
      // Both drives share the snapshot lifetime, even on a failed launch.
      outcome = await pending
    }
    let secondary = outcome?.value
    try {
      if (workerCleanup?.error) throw workerCleanup.error
      if (workerCleanup && !confirmedRemoval(workerCleanup.removed, workerTarget.stageInstance, primary.stageInstance?.host, args.runId)) {
        throw new Error(workerCleanup.removed?.error ?? 'worker instance removal unconfirmed')
      }
      if (outcome?.error) throw outcome.error
      if (outcome && 'removed' in outcome && !confirmedRemoval(outcome.removed, other.stageInstance, primary.stageInstance?.host, args.runId)) {
        throw new Error(outcome.removed?.error ?? 'selftest instance removal unconfirmed')
      }
      const busy = spareRefusal(secondary, sibling.stageInstance, { id, host: primary.stageInstance?.host, runId: args.runId })
      let otherTarget = other
      if (busy && !signal?.aborted && primary.stageInstance?.state === 'live') {
        if (otherReady) throw new Error('a ready service instance cannot report a slot refusal')
        // A missing result or an unproved idle state forbids a second command
        // on this instance, even if a slot on the host was certainly refused.
        readPart(await partEvidence(args, primary, workerTarget, id, true), 'worker')
        primary.selftestFallback = { reason: busy, attempt: secondary }
        otherTarget = partitionTarget(target, id, 'others', { reuse: true, browserId })
        secondary = await drive({ ...args, dirName: args.dirName + '-others-serial', target: otherTarget, onInstanceHeld: null })
      }
      return await combine(args, { primary, workerTarget, secondary, otherTarget, busy, elapsed: Math.max(0, clock.now() - start), id, browserId })
    } catch (error) {
      return { ...primary, otherSelftests: secondary, partitionFailure: true, result: 'unavailable',
        durationMs: Math.max(0, clock.now() - start), error: [primary.error, error.message].filter(Boolean).join(' / ') }
    } finally {
      if (workerCleanup?.removed) primary.stageInstance.destroyed = workerCleanup.removed
      if (outcome?.removed) secondary.stageInstance.destroyed = outcome.removed
    }
  }
}
