// A test drive over SSH: the candidate archive verified on arrival, each command in its confinement, and the
// listing of what the remote side left.
import { managedRemoteCommand, stopRemoteCommands, controlDir, unitName, probeCommands, confinementLevel, withConfinementDefaults, stopNamedUnits, readServiceIdentity, armInstanceExpiry, claimInstance, reopenInstance } from '../remote-check-process.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { shellQuote } from '../ssh.mjs'
import { runProcess } from '../process.mjs'
import { instanceStep } from '../dependency-sync.mjs'
import { sha256, NL, sha256File, sha256Prefixed } from './basics.mjs'
import { discardInstance, runBusy } from './stage-instance.mjs'
import { compareCandidate } from './compare.mjs'
import { runOne, runCommandSet, judge, settleReported } from './commands.mjs'

export async function runCommandsOverSsh ({ connection, host, target, rebuilt, dir, runDir, result, materialized, clock, signal, candidateEntries, keep = null, continueFrom = null, runId = null, onDriveWait = null, afterStep = null, stored = null }) {
  // Pinned to the host whose slot this drive holds: every invocation below uses it.
  const { command: SSH, args: sshArgs } = connection
  // A directory that is ours alone: named for the revision AND a fresh random
  // suffix, created without -p so an existing one is an error, never reused.
  // Only a proved kept instance is another drive's directory (claim, below).
  let remoteDir = `${target.ssh.workdir.replace(/\/+$/, '')}/devpanel-check-${sha256(result.revision ?? result.ofRevision ?? `base:${result.baseCommit}`).slice(0, 12)}-${crypto.randomBytes(6).toString('hex')}`
  // The engine's launch bookkeeping lives beside the candidate, owned by the
  // SSH account alone: candidate code can neither forge nor erase it (R8-4).
  let control = controlDir(remoteDir)
  const structured = confinementLevel(target) === 'structured'
  let storedFile = null   // the stored results' file, once sent (put, below)
  // The unit user and home: the project's, else the host settings'. A candidate
  // command without them is refused here, before anything is sent.
  const confinement = withConfinementDefaults(target.confinement ?? {})
  // A drive of privileged commands only runs as the SSH account: no handover,
  // no unit user, no candidate probe.
  const hasCandidates = [...(target.commands ?? []), ...(target.finallyCommands ?? [])].some((c) => c.kind === 'candidate')
  if (hasCandidates && (!confinement.user || !confinement.home)) {
    throw new Error('the test drive has kind: candidate commands but no unit user and home: set testDrive.confinement.user and .home in the project, or testDrive.confinement in the host settings')
  }

  // What is on the far side, as entries comparable to the fingerprint: sha256
  // of every regular file, target of every symlink, mode of each.
  const listRemote = async (listingSignal = signal) => {
    const listing = await runProcess({ command: SSH, args: [...sshArgs, `cd ${shellQuote(remoteDir)} && find . -type d \\( -name .git -o -name node_modules -o -name .devpanel-lock \\) -prune -o -type f -printf '%m\\t%p\\n' -exec sha256sum {} + ; echo '--links--'; find . -type d \\( -name .git -o -name node_modules -o -name .devpanel-lock \\) -prune -o -type l -printf '%p\\t%l\\n'`], signal: listingSignal })
    if (listing.code !== 0) { materialized.detail = `remote listing failed: ${listing.stderr.slice(0, 200)}`; return null }
    return parseRemoteListing(listing.stdout)
  }
  const cleanup = async () => {
    try {
      const removed = await runProcess({ command: SSH, args: [...sshArgs, `rm -rf ${shellQuote(remoteDir)} ${shellQuote(control)} ${shellQuote(remoteDir + '.tar')}${storedFile ? ` ${shellQuote(storedFile)}` : ''}`], signal: AbortSignal.timeout(30000) })
      materialized.cleanup = { passed: removed.code === 0 && !removed.cancelled, exitCode: removed.code, stderr: removed.stderr?.slice(0, 2000), remoteDir, archive: remoteDir + '.tar' }
    } catch (error) {
      materialized.cleanup = { passed: false, error: error.message, remoteDir, archive: remoteDir + '.tar' }
    }
    if (!materialized.cleanup.passed) throw new Error(`staging cleanup failed; candidate or archive may remain at ${remoteDir} and ${remoteDir}.tar`)
  }

  // A kept smoke instance becomes this drive's only when all of it is proved: the
  // service units are the same starts, the candidate is still the revision. The
  // smoke's logs are copied first, so a claim never leaves records without them.
  const claim = async () => {
    const { instance, smoke, plan } = continueFrom
    const fresh = { remoteDir, control }
    const refuse = async (reason, detail) => {
      const discarded = await discardInstance({ target, instance, connection })
      result.continuation = { continued: false, reason, detail, discarded }
      await Promise.all(plan.smokeRun.flatMap((id) => [`${id}.log`, `${id}.stdout`].map((f) => fs.rm(path.join(dir, f), { force: true }))))
      ;({ remoteDir, control } = fresh)
      materialized.detail = null
      return null
    }
    if (instance.host && instance.host !== host) return refuse('host-changed', `the instance runs on ${instance.host} and this drive holds a slot on ${host}`)
    const smokeDir = path.join(runDir, smoke.dir)
    try {
      for (const id of plan.smokeRun) for (const file of [`${id}.log`, `${id}.stdout`]) await fs.copyFile(path.join(smokeDir, file), path.join(dir, file))
    } catch (error) { return refuse('unreadable', `the smoke's logs could not be copied: ${error.message}`) }
    remoteDir = instance.remoteDir
    control = controlDir(remoteDir)
    const bound = signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000)
    const claimed = await runProcess({ command: SSH, args: [...sshArgs, claimInstance(remoteDir, { control, services: instance.services })], signal: bound })
    if (claimed.code !== 0 || claimed.cancelled) return refuse('unreadable', `the claim could not run: ${claimed.stderr?.slice(0, 300) ?? `exit ${claimed.code}`}`)
    const said = claimed.stdout.split(NL).find((l) => l.startsWith('devpanel-claim: '))?.slice('devpanel-claim: '.length) ?? 'unreadable the claim said nothing'
    if (said !== 'ok') {
      const space = said.indexOf(' ')
      return refuse(space < 0 ? said : said.slice(0, space), space < 0 ? null : said.slice(space + 1))
    }
    const listed = await listRemote()
    if (!listed) return refuse('unreadable', materialized.detail)
    const drift = compareCandidate(candidateEntries, listed)
    const bad = [...drift.modified, ...drift.deleted, ...drift.reappeared]
    if (bad.length) return refuse('candidate-changed', `the instance no longer holds the revision (${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''})`)
    const reopened = await runProcess({ command: SSH, args: [...sshArgs, reopenInstance(remoteDir, { control })], signal: bound })
    if (reopened.code !== 0 || reopened.cancelled) return refuse('unreadable', `the instance could not be reopened: ${reopened.stderr?.slice(0, 300) ?? ''}`)
    materialized.method = 'smoke-instance'
    materialized.detail = null
    materialized.beforeCommands = { modified: 0, deleted: 0, added: drift.added.length, reappeared: 0 }
    return new Map(smoke.commands.filter((c) => plan.smokeRun.includes(c.id)).map((c) => [c.id, { ...c, fromSmoke: smoke.dir }]))
  }
  const carried = continueFrom ? await claim() : null

  if (!carried) {
    // Archive the verified reconstruction; prove the bytes arrived intact.
    const archive = path.join(dir, 'candidate.tar')
    const tar = await runProcess({ command: 'tar', args: ['-C', rebuilt, '--exclude=.git', '-cf', archive, '.'], signal })
    if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.slice(0, 200)}`)
    // Hashed and sent as streams: the archive of a large candidate is hundreds of
    // megabytes, and reading it whole into memory for each check spiked the
    // server's RSS (and cannot work past 2 GiB). The bytes go to stdin as bytes;
    // no string round-trip re-encodes them.
    const localHash = await sha256File(archive)
    materialized.archiveSha256 = localHash
    materialized.archiveBytes = (await fs.stat(archive)).size
    let upload
    try {
      upload = await runProcess({
        command: SSH, args: [...sshArgs, `mkdir ${shellQuote(remoteDir)} && mkdir -m 0700 ${shellQuote(control)} && cat > ${shellQuote(remoteDir + '.tar')} && sha256sum ${shellQuote(remoteDir + '.tar')} | cut -d' ' -f1 && tar -C ${shellQuote(remoteDir)} -xf ${shellQuote(remoteDir + '.tar')} && rm -f ${shellQuote(remoteDir + '.tar')}`],
        stdin: createReadStream(archive), signal
      })
    } finally {
      // Only its hash is evidence; a local copy kept per check grows without
      // bound. The candidate is rebuildable from base + patch.
      await fs.rm(archive, { force: true })
    }
    if (upload.code !== 0) throw new Error(`upload failed: ${upload.stderr.slice(0, 300)}`)
    const remoteHash = upload.stdout.trim().split(NL)[0]
    materialized.remoteSha256 = remoteHash
    if (remoteHash !== localHash) {
      materialized.verified = false
      throw new Error('archive hash on arrival differs from the archive sent; the result would not be bound to the revision')
    }

    // Before any command: the remote directory must contain exactly the
    // candidate — nothing missing, nothing extra. A stale or pre-populated
    // directory would let a fixture that is not in the candidate make a test pass.
    const arrived = await listRemote()
    const before = arrived ? compareCandidate(candidateEntries, arrived) : null
    materialized.beforeCommands = before ? { modified: before.modified.length, deleted: before.deleted.length, added: before.added.length, reappeared: before.reappeared.length } : null
    if (!before || before.modified.length || before.deleted.length || before.added.length || before.reappeared.length) {
      materialized.verified = false
      await cleanup()
      const extra = before ? [...before.added, ...before.modified, ...before.deleted, ...before.reappeared] : []
      throw new Error(`the remote candidate differs from the revision before any command ran${extra.length ? ` (${extra.slice(0, 5).join(', ')})` : ''}; the directory is not a faithful copy`)
    }
  }

  const finalizerIds=new Set((target.finallyCommands??[]).map(c=>c.id))
  const all = [...(target.commands ?? []), ...(target.finallyCommands ?? [])]
  const units = Object.fromEntries(all.filter(c => c.kind === 'candidate').map(c => [c.id, unitName(remoteDir, c.id)]))
  const options = { control, units, confinement, keepSeconds: keep?.seconds ?? 0, runId }
  const remoteSpawn = c => ({command:SSH,remoteTimeout:true,args:[...sshArgs,managedRemoteCommand(remoteDir,c,finalizerIds.has(c.id),options)]})
  const stop = async({ services = true } = {})=>{
    try {
      const stopped=await runProcess({command:SSH,args:[...sshArgs,stopRemoteCommands(remoteDir,{ control, services })],signal:AbortSignal.timeout(60000)})
      materialized.remoteTermination={confirmed:stopped.code===0&&!stopped.cancelled,stderr:stopped.stderr?.slice(-2000)}
    }catch(error){materialized.remoteTermination={confirmed:false,error:error.message}}
  }
  result.confinement = { level: 'remote-unconfined', reason: structured ? null : 'the test drive declares no command kinds' }
  if (structured) {
    // Candidate commands run as the unit user; when the SSH account is root
    // the verified candidate is handed to it. Ownership is not in the
    // fingerprint (modes are), so arrival evidence is unaffected.
    const user = hasCandidates ? confinement.user : undefined
    if (hasCandidates && !carried) {
      const own = await runProcess({ command: SSH, args: [...sshArgs, `if [ "$(id -u)" = 0 ]; then chown -R -h ${shellQuote(user + ':')} ${shellQuote(remoteDir)}; fi`], signal })
      if (own.code !== 0) throw new Error(`could not hand the candidate to ${user}: ${own.stderr.slice(0, 200)}`)
    }
    // The probe decides the label, never whether the checks run (P6): a
    // target whose fence cannot be proved is reported as unconfined.
    const probe = []
    for (const command of probeCommands(target.projectRoot ?? null, confinement.home, [...(confinement.readOnly ?? []), ...(confinement.writable ?? [])])) {
      if (command.kind === 'candidate' && !hasCandidates) continue
      probe.push(await runOne({ command, cwd: null, dir, clock, signal, spawn: remoteSpawn }))
    }
    const failed = probe.filter(p => !p.passed).map(p => p.id)
    result.confinement = failed.length
      ? { level: 'remote-unconfined', reason: `confinement probe failed: ${failed.join(', ')} (see its log)`, probe: probe.map(p => ({ id: p.id, passed: p.passed, log: p.log })) }
      : { level: 'remote-enforced', user, probe: probe.map(p => ({ id: p.id, passed: p.passed, log: p.log })) }
  }
  const once = (c) => runOne({ command: c, cwd: null, dir, clock, signal, spawn: remoteSpawn })
  // Beside the candidate, never in it: the directory was proved to hold the revision and nothing else. Its name is one
  // no command can know, and it is made new (`set -C`), so nothing placed there before can lead it elsewhere.
  const put = async (text) => {
    const file = `${remoteDir}.${crypto.randomBytes(6).toString('hex')}.results.json`
    const sent = await runProcess({ command: SSH, args: [...sshArgs, `umask 022 && set -C && cat > ${shellQuote(file)}`], stdin: text, signal })
    if (sent.code !== 0 || sent.cancelled) throw new Error(`they could not be sent to the stage: ${sent.stderr?.slice(0, 300) || `exit ${sent.code}`}`)
    return (storedFile = file)
  }
  const test = (c) => stored?.covers(c) ? stored.run(c, once, put) : once(c)
  try {
    // A continued drive walks the same declared order under the same skip rules
    // and only does not execute what the smoke ran, so comparison and gating
    // read the records a fresh drive with these outcomes would leave: a smoke
    // command a fresh drive would have skipped reads as not run.
    await runCommandSet({ commands: target.commands, result, signal, afterStep, run: (command) => carried?.get(command.id) ?? instanceStep(command, (c) => runBusy(c, () => test(c), { clock, signal, onWait: onDriveWait, host, dir: result.dir }), { target, result, clock, onWait: onDriveWait, host, signal }) })
  } finally {
    if (carried) {
      const { instance, smoke, plan } = continueFrom
      const counted = new Set(result.commands.map((c) => c.id))
      const notCounted = plan.smokeRun.filter((id) => !counted.has(id))
      await Promise.all(notCounted.flatMap((id) => [`${id}.log`, `${id}.stdout`].map((f) => fs.rm(path.join(dir, f), { force: true }))))
      result.continuedFrom = { dir: smoke.dir, revision: instance.revision, remoteDir, services: instance.services,
        smokeRun: plan.smokeRun.filter((id) => counted.has(id)), ran: result.commands.filter((c) => !c.fromSmoke).map((c) => c.id),
        outOfPosition: plan.outOfPosition, declaredBeforeServices: plan.declaredBeforeServices,
        notCounted: notCounted.map((id) => ({ id, reason: (result.skipped ?? []).find((s) => s.id === id)?.reason ?? 'the drive ended before it', dir: smoke.dir, log: `${id}.log` })),
        smokeRunDurationMs: result.commands.filter((c) => c.fromSmoke).reduce((sum, c) => sum + (c.durationMs ?? 0), 0),
        keptForMs: Math.max(0, clock.now() - Date.parse(instance.keptAt)) }
      // A fresh drive would not have started these: a finalizer must not find them.
      const skippedServices = plan.services.filter((id) => notCounted.includes(id)).map((id) => unitName(remoteDir, id))
      if (skippedServices.length) {
        const stopped = await runProcess({ command: SSH, args: [...sshArgs, stopNamedUnits(remoteDir, { control, units: skippedServices })], signal: AbortSignal.timeout(60000) }).catch((error) => ({ code: null, stderr: error.message }))
        materialized.skippedServicesStopped = { units: skippedServices, confirmed: stopped.code === 0 && !stopped.cancelled, stderr: stopped.stderr?.slice(-2000) }
      }
    }
    // Services (the started application) outlive this stop: a finalizer may
    // still need them (a report collector). The final stop takes them too.
    await stop({ services: false })
    // A cancelled turn still needs logs and process cleanup. Each finalizer is
    // bounded independently and cannot inherit the already-aborted turn signal.
    for (const command of target.finallyCommands ?? []) {
      result.commands.push(await runOne({ command, cwd: null, dir, clock, spawn: remoteSpawn }))
    }
  }
  // A smoke that passed leaves its instance for the full drive. Anything short of
  // an instance proved quiet, listed and armed takes the ordinary end below, so
  // keeping never changes what the smoke's own result says.
  const keepInstance = async () => {
    const services = (target.commands ?? []).filter((c) => c.kind === 'candidate' && c.service === true)
    if (signal?.aborted) return 'the drive was cancelled'
    if (!services.length) return 'it has no service'
    const unsettled = result.commands.find((c) => c.required !== false && !c.passed)?.id ?? result.commands.find((c) => c.exitCode === null || c.timedOut || c.signal)?.id
    if (unsettled || result.skipped?.length) return `${unsettled ?? result.skipped[0].id} did not finish normally`
    await stop({ services: false })
    if (!materialized.remoteTermination?.confirmed) return 'its commands could not be proved stopped'
    const unitsOf = services.map((c) => ({ id: c.id, unit: unitName(remoteDir, c.id) }))
    const read = await runProcess({ command: SSH, args: [...sshArgs, readServiceIdentity(unitsOf.map((u) => u.unit))], signal: AbortSignal.timeout(60000) })
    if (read.code !== 0) return `its services could not be read: ${read.stderr?.slice(0, 200)}`
    const identity = new Map(read.stdout.split(NL).filter(Boolean).map((l) => { const [unit, state, id] = l.split('\t'); return [unit, { state, id }] }))
    const down = unitsOf.find((u) => identity.get(u.unit)?.state !== 'active' || !identity.get(u.unit)?.id)
    if (down) return `service ${down.id} is not active`
    const listed = await listRemote()
    if (!listed) return 'its candidate could not be listed with the service running'
    const drift = compareCandidate(candidateEntries, listed)
    if (drift.modified.length || drift.deleted.length || drift.reappeared.length) return 'its commands changed the candidate'
    const armed = await runProcess({ command: SSH, args: [...sshArgs, armInstanceExpiry(remoteDir, { control, seconds: keep.seconds })], signal: AbortSignal.timeout(60000) })
    if (armed.code !== 0) return `its expiry timer could not be armed: ${armed.stderr?.slice(0, 200)}`
    materialized.remoteEntries = listed
    materialized.cleanup = { deferred: true, remoteDir }
    result.kept = { remoteDir, host, services: unitsOf.map((u) => ({ ...u, invocationId: identity.get(u.unit).id })), keptAt: clock.iso(), keepSeconds: keep.seconds, expiresAt: new Date(clock.now() + keep.seconds * 1000).toISOString() }
    return null
  }
  if (keep) {
    const notKept = await keepInstance()
    if (!notKept) { judge(result); return }
    result.instanceNotKept = notKept
  }
  await stop()
  materialized.remoteEntries = await listRemote(signal?.aborted ? AbortSignal.timeout(30000) : signal)
  const isFinalizer = (c) => (target.finallyCommands ?? []).some(f => f.id === c.id)
  const failedFinalizers = result.commands.filter(c => isFinalizer(c) && c.required !== false && !c.passed).map(c => c.id)
  // A required command that failed before the finalizers is evidence against
  // the candidate. A collector that then finds nothing to collect (a tester
  // that never booted) is a consequence, and must not turn that failure into
  // `unavailable`: only `failed` gives the author another round.
  const failedCommands = result.commands.filter(c => !isFinalizer(c) && c.required !== false && !c.passed && !c.unavailable).map(c => c.id)
  if (failedFinalizers.length || !materialized.remoteTermination?.confirmed) {
    // Name what failed: a required finalizer (often a result collector) is not a cleanup fault.
    const causes = [
      ...(failedFinalizers.length ? [`required finalizer ${failedFinalizers.join(', ')} failed`] : []),
      ...(materialized.remoteTermination?.confirmed ? [] : ['remote command termination not confirmed'])
    ]
    result.error = `${failedCommands.length ? `required command ${failedCommands.join(', ')} failed; ` : ''}${causes.join('; ')}; candidate retained at ${remoteDir} for inspection`
    result.result = failedCommands.length ? 'failed' : 'unavailable'
  } else {
    await cleanup()
    judge(result)
  }
  settleReported(result, target)
  if (signal?.aborted) { result.error = 'cancelled'; result.result = 'unavailable' }

}

/**
 * The remote listing, as fingerprint-shaped entries. `find -printf '%m\t%p'`
 * lines give modes, `sha256sum` lines give content, and the section after
 * `--links--` gives symlink targets, hashed the way the fingerprint hashes them.
 */
export function parseRemoteListing (stdout) {
  const modes = new Map()
  const hashes = new Map()
  const links = new Map()
  let inLinks = false
  for (const raw of stdout.split(NL)) {
    const line = raw.replace(/\r$/, '')
    if (!line) continue
    if (line === '--links--') { inLinks = true; continue }
    if (inLinks) {
      const [p, target] = line.split('\t')
      if (p) links.set(p.replace(/^\.\//, ''), target ?? '')
      continue
    }
    const tab = line.indexOf('\t')
    if (tab > 0 && /^[0-7]+$/.test(line.slice(0, tab))) { modes.set(line.slice(tab + 1).replace(/^\.\//, ''), line.slice(0, tab)); continue }
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line)
    if (m) hashes.set(m[2].replace(/^\.\//, ''), m[1])
  }
  const entries = []
  for (const [p, hex] of hashes) entries.push({ path: p, status: 'present', contentHash: `sha256:${hex}`, mode: (modes.get(p) ?? '').padStart(6, '0') })
  for (const [p, target] of links) entries.push({ path: p, status: 'present', contentHash: sha256Prefixed(`link:${target}`), mode: 'link' })
  return entries
}
