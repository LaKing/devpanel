// Project infrastructure: what is wrong with a project's declared infrastructure, test-drive tiers and local checks.
import { reservedEnvironmentErrors } from '../config/release-plan.mjs'
import { targetedErrors, modulesErrors } from './modules-errors.mjs'
import { confinedCommandErrors } from './confined.mjs'

export function infrastructureErrors (infra) {
  if (!infra) return []
  const environments = [infra.staging, ...infra.deployments]
  const errors = []
  if (new Set(environments.map(e => e.id)).size !== environments.length) errors.push('environment ids must be unique')
  errors.push(...reservedEnvironmentErrors(infra))
  for (const e of infra.deployments) if (e.fullVerification) errors.push(`${e.id}: fullVerification applies to the staging environment only`)
  if (infra.deployments.some(e => e.ssh.hostRef === infra.staging.ssh.hostRef)) errors.push('staging and deployment containers must have different SSH host references')
  if (!infra.testDrive.commands.some(c => c.required !== false)) errors.push('testDrive needs at least one required command')
  const commands = [...infra.testDrive.commands, ...(infra.testDrive.finallyCommands ?? [])]
  if (new Set(commands.map(c => c.id)).size !== commands.length) errors.push('testDrive command ids must be unique')
  errors.push(...confinedCommandErrors(infra.testDrive))
  // `needs` names earlier commands; finalizers always run, so they need nothing.
  infra.testDrive.commands.forEach((c, i) => {
    for (const id of c.needs ?? []) if (!infra.testDrive.commands.slice(0, i).some(e => e.id === id)) errors.push(`${c.id}: needs must name an earlier command (${id})`)
  })
  for (const c of infra.testDrive.finallyCommands ?? []) if (c.needs) errors.push(`${c.id}: finallyCommands always run and cannot declare needs`)
  errors.push(...reportingErrors(infra.testDrive))
  errors.push(...tierErrors(infra.testDrive))
  // The project's tiers and baseline are the full verification; the modules tier stands beside them.
  errors.push(...modulesErrors({ modules: infra.testDrive.modules, confinement: infra.testDrive.confinement }))
  for (const name of infra.testDrive.baselineCache?.stagingFiles ?? []) if (!infra.staging.files?.[name]) errors.push(`testDrive.baselineCache.stagingFiles: ${name} is not in infrastructure.staging.files`)
  const deployment = [...(infra.stagingDeployment?.commands ?? []), ...(infra.stagingDeployment?.diagnostics ?? [])]
  if (new Set(deployment.map(c => c.id)).size !== deployment.length) errors.push('stagingDeployment command ids must be unique')
  if (deployment.some(c => c.required === false)) errors.push('stagingDeployment commands must all be required')
  for (const e of environments) {
    if (!/^\/[A-Za-z0-9_./-]+$/.test(e.ssh.workdir) || e.ssh.workdir.split('/').includes('..')) errors.push(`${e.id}: SSH workdir must be an absolute shell-safe path without parent traversal`)
  }
  for (const id of Object.keys(infra.release?.targets ?? {})) if (!environments.some(e => e.id === id)) errors.push(`release target ${id} is not a declared environment`)
  return errors
}

/** `reportsUnavailable` decides a drive's result, so it means nothing on a command that decides none. */
function reportingErrors (target) {
  return [
    ...target.commands.filter((c) => c.reportsUnavailable && c.required === false).map((c) => `${c.id}: reportsUnavailable applies to a required command`),
    ...(target.finallyCommands ?? []).filter((c) => c.reportsUnavailable).map((c) => `${c.id}: reportsUnavailable does not apply to finallyCommands`)
  ]
}

/**
 * A smoke tier is a subset of the target that must run on its own: every id
 * exists, and what a smoke command needs or joins is in the smoke tier too.
 * Tiers defer the full drive to the approved revision, so every-revision
 * timing contradicts them.
 */
export function tierErrors (target) {
  const smoke = target?.tiers?.smoke
  if (!smoke) return []
  const errors = []
  const all = [...(target.commands ?? []), ...(target.finallyCommands ?? [])]
  for (const id of smoke) if (!all.some(c => c.id === id)) errors.push(`tiers.smoke: ${id} is not a command of the target`)
  for (const c of all.filter(c => smoke.includes(c.id))) {
    for (const id of [...(c.needs ?? []), ...(c.join ? [c.join] : [])]) if (!smoke.includes(id)) errors.push(`tiers.smoke: ${c.id} needs ${id}, which is not in the smoke tier`)
  }
  if (target.timing === 'every-revision') errors.push('tiers run the full drive on the approved revision; timing: every-revision contradicts them')
  errors.push(...targetedErrors(target, all))
  return errors
}

/**
 * A project's own local checks (projects/<id>.yaml `checks`): the structural
 * rules the schema cannot say. They run on this host through the local check
 * fence, so the SSH test drive's confinement options mean nothing here, and a
 * project names one check mechanism, never both.
 */
export function localChecksErrors (project) {
  const checks = project?.checks
  if (!checks) return []
  const errors = []
  if (project.infrastructure) errors.push('declare checks either as infrastructure.testDrive (SSH staging) or as checks (local), not both')
  if (!checks.commands.some(c => c.required !== false)) errors.push('checks needs at least one required command')
  const all = [...checks.commands, ...(checks.finallyCommands ?? [])]
  if (new Set(all.map(c => c.id)).size !== all.length) errors.push('checks command ids must be unique')
  checks.commands.forEach((c, i) => {
    for (const id of c.needs ?? []) if (!checks.commands.slice(0, i).some(e => e.id === id)) errors.push(`${c.id}: needs must name an earlier command (${id})`)
  })
  for (const c of checks.finallyCommands ?? []) if (c.needs) errors.push(`${c.id}: finallyCommands always run and cannot declare needs`)
  errors.push(...reportingErrors(checks))
  for (const c of all) {
    const options = ['kind', 'network', 'service', 'join', 'unprivilegedPorts', 'lifetimeSeconds', 'startedMarker', 'startedTimeoutSeconds'].filter(k => c[k] !== undefined)
    if (options.length) errors.push(`${c.id}: ${options.join(', ')} belong to an SSH test drive; local checks run through the local check fence`)
  }
  errors.push(...tierErrors(checks))
  return errors
}
