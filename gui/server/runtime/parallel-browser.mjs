import fs from 'node:fs/promises'
import path from 'node:path'
import { instanceCap, destroyInstance } from './stage-instances.mjs'
import { confirmedRemoval, cycleInstanceName, spareRefusal } from './instance-drive.mjs'
import { sameStageInputs } from './instance-inputs.mjs'
import { instanceCycleTarget } from './full-verification-drive.mjs'
import { exitedOnItsOwn } from './modules-tier.mjs'

// Keep the raw browser output on its own instance and in the primary
// directory, whose whole contents are covered by the comparison digest.
export async function copyBrowserOutput (runDir, from, to, command) {
  for (const ext of ['log', 'stdout']) {
    const name = command.id + '.' + ext
    try {
      await fs.copyFile(path.join(runDir, from, name), path.join(runDir, to, name))
    } catch (error) {
      if (command.passed || error.code !== 'ENOENT') throw error
    }
  }
}

// The browser has its own reconstructed tree, command logs, collectors and slot.
// Both instances belong to the same drive id for stop, crash recovery and cleanup.
// The primary owns a slot before the optional second drive can compete for one.
export function parallelBrowserDrive ({ infra, cycleId, project, drive, remove = destroyInstance }) {
  const suite = infra.testDrive.modules.instance.fullSuite
  if (!suite?.parallelBrowser || !suite.browser || process.env.DEVPANEL_SERIAL_VERIFICATION === '1') return drive
  const browser = suite.browser.id
  const sibling = instanceCycleTarget(infra, cycleInstanceName(cycleId, project + '/browser'))
  if (instanceCap(sibling.stageInstance) < 2) return drive
  const startOnce = { ...sibling.stageInstance.start }
  delete startOnce.busyExitCodes
  const separate = {
    ...sibling,
    stageInstance: { ...sibling.stageInstance, tryOnly: true, start: startOnce },
    commands: sibling.commands.filter(c => c.id !== suite.test.id)
  }

  return async args => {
    const { target, onInstanceHeld, runDir, clock } = args
    if (target.stageInstance.name === sibling.stageInstance.name) return drive(args)
    const start = clock.now()
    const primary = { ...target, commands: target.commands.filter(c => c.id !== browser) }
    const browserArgs = { ...args, dirName: args.dirName + '-browser', target: separate }
    let pending

    const launch = owner => {
      if (args.signal?.aborted || pending) return
      // An exhausted pool must never leave the suite holding its own slot and
      // waiting for another. The remote host can also have a lower limit.
      pending = Promise.resolve().then(async () => {
        const value = await drive({ ...browserArgs, onDriveWait: null, onInstanceHeld: () => onInstanceHeld?.(owner) })
        if (value.instancePoolFull) onInstanceHeld?.(owner)
        // The selftest instance stays up for reruns. The browser has no reruns.
        if (value.stageInstance?.name === sibling.stageInstance.name && value.stageInstance.state === 'live' &&
            value.stageInstance.root === sibling.stageInstance.root && value.stageInstance.host === owner?.host) {
          const removed = await remove(sibling.stageInstance.name, { reason: 'browser-finished', clock, runId: args.runId })
          if (removed) value.stageInstance.destroyed = removed
        }
        return { value }
      }).catch(error => ({ error }))
    }
    let result, other
    try {
      result = await drive({ ...args, target: primary, onInstanceHeld: launch })
    } finally {
      // A rejected primary cannot race workspace removal with a live browser.
      other = await pending
    }
    if (!other) return { ...result, result: 'unavailable', error: result.error ?? 'browser instance never started' }
    let branch = other.value
    const busy = spareRefusal(branch, sibling.stageInstance, { id: browser, host: result.stageInstance?.host, runId: args.runId })
    // A live instance can still be running a command whose reply was lost.
    // A refused browser reservation alone does not make that instance idle.
    const suiteCommand = result.commands?.find(c => c.id === suite.test.id)
    const settled = !result.partitionFailure && result.result !== 'unavailable' && suiteCommand &&
      !suiteCommand.timedOut && !suiteCommand.signal && !suiteCommand.unavailable &&
      (suiteCommand.passed ? suiteCommand.exitCode === 0 : exitedOnItsOwn(suiteCommand))
    if (busy && settled && !args.signal?.aborted && result.stageInstance?.state === 'live') {
      result.browserFallback = { reason: busy, attempt: branch }
      // The normal drive runner reuses the already running instance. No load or
      // restart: preserve the state on which the original serial browser ran.
      branch = await drive({ ...args, dirName: args.dirName + '-browser-serial', onInstanceHeld: null,
        target: { ...target, commands: target.commands.filter(c => c.id === browser) } })
    } else if (other.error) throw other.error
    result.durationMs = Math.max(0, clock.now() - start)
    result.browserDrive = branch
    if (!branch) return { ...result, result: 'unavailable', error: 'missing browser drive' }
    const command = branch.commands?.find(c => c.id === browser)
    if (command) {
      result.commands.push(command)
      await copyBrowserOutput(runDir, branch.dir, result.dir, command)
    }
    // Never let a selftest rerun or inherited failure hide missing browser
    // evidence, a different snapshot, a failed collector or a browser failure.
    const expected = (busy ? target : sibling).stageInstance
    const actual = branch.stageInstance
    const receipt = actual?.destroyed
    const removed = confirmedRemoval(receipt, expected, actual?.host, args.runId)
    const sameInputs = busy || sameStageInputs(result, branch)
    const complete = !args.signal?.aborted && actual?.state === 'live' && actual.fresh === !busy &&
      actual.name === expected.name && actual.root === expected.root && actual.host && actual.host === result.stageInstance?.host &&
      (busy ? !receipt : removed) && command?.passed && command.exitCode === 0 && !command.signal && !command.timedOut &&
      !command.unavailable && command.run === (busy ? target : sibling).commands.find(c => c.id === browser)?.run &&
      branch.commands.filter(c => c.id === browser).length === 1 &&
      (target.finallyCommands ?? []).every(c => c.required === false || branch.commands.some(r => r.id === c.id && r.passed))
    if (!complete || !sameInputs || !result.treeIdentity || result.treeIdentity !== branch.treeIdentity ||
        result.baseCommit !== args.baseCommit || branch.baseCommit !== args.baseCommit ||
        branch.result !== 'passed' || branch.skipped?.some(c => c.required !== false)) {
      result.browserFailure = true
      result.result = sameInputs && branch.result === 'failed' && command && !command.passed && result.result !== 'unavailable' ? 'failed' : 'unavailable'
      const error = !sameInputs ? 'browser instance did not prove the same base release and golden copy'
        : !busy && actual?.state === 'live' && !removed ? 'browser instance removal unconfirmed' : 'full browser check failed or did not prove the same snapshot'
      result.error = [result.error, branch.error ?? error].filter(Boolean).join(' / ')
    }
    return result
  }
}
