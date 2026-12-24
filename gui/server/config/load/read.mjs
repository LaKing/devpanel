// Reading the configuration from the filesystem: roster, strategies, playbooks, projects, with the host-config union.
import fs from 'node:fs/promises'
import path from 'node:path'
import { infrastructureErrors, localChecksErrors, modulesErrors, tierErrors } from '../../infrastructure.mjs'
import { treeProblems } from '../../runtime/head-trees.mjs'
import { targetErrors } from '../../runtime/tooling-mounts.mjs'
import { orderedReads } from '../../runtime/ordered-reads.mjs'
import { hostConfigDir, discover } from '../host-config.mjs'
import { hostSettings } from '../host-settings.mjs'
import { CONFIG_ROOT, err, getValidator, readYaml, validate, listFiles } from './basics.mjs'
import { engineOnlyErrors } from './engine-only.mjs'

/** Tooling mounts and commands name host paths of one project, and reconcile policy names its files: projects/<id>.yaml only. */
function projectOnlyTooling (data, file, errors) {
  const found = ['mounts', 'commands'].filter((key) => data.workspace?.tooling?.[key] !== undefined)
  for (const key of found) err(errors, `workspace.tooling.${key} is a project setting (projects/<id>.yaml), not a strategy or playbook one`, file, `/workspace/tooling/${key}`)
  if (data.workspace?.reconcile !== undefined) err(errors, 'workspace.reconcile is a project setting (projects/<id>.yaml), not a strategy or playbook one', file, '/workspace/reconcile')
  if (data.workspace?.codingHeadTrees !== undefined) err(errors, 'workspace.codingHeadTrees is a project setting', file, '/workspace/codingHeadTrees')
  if (data.workspace?.generatedFiles !== undefined) err(errors, 'workspace.generatedFiles is a project setting (projects/<id>.yaml), not a strategy or playbook one', file, '/workspace/generatedFiles')
  return found.length > 0 || ['reconcile', 'codingHeadTrees', 'generatedFiles'].some((key) => data.workspace?.[key] !== undefined)
}

// --- discovery -------------------------------------------------------------

// Read independent documents together. Consume them in discovery order so
// duplicate IDs, validation diagnostics and the first bad file are stable.
async function documents (files) {
  return orderedReads(files, 8, async entry => {
    try { return { ...entry, ...await readYaml(entry.file) } }
    catch (error) { return { ...entry, error } }
  })
}

/**
 * Every roster entry, strategy, playbook and adapter file, schema-validated.
 * Roster, playbooks and projects are each the union of the in-tree directory and the
 * host directory's (host-config.mjs); a host file shadows the in-tree one of the same
 * name. A roster entry on a harness the host settings disable is left out, so no
 * seat, supervisor or fallback can name it.
 */
export async function loadConfig ({ root = CONFIG_ROOT, hostDir = hostConfigDir({ root }) } = {}) {
  const errors = []
  const roster = new Map()
  const strategies = new Map()
  const playbooks = new Map()
  const sources = {}
  const shadowed = []
  // Category directories that could not be read for another reason than absence (host-config.mjs overlay): they
  // load as empty, as always; a caller that must not take that for an empty category reads `unreadable`.
  const unreadable = []
  // One read of the schemas per load, when the first file needs them.
  let validating = null
  const validator = () => (validating ??= getValidator(root))
  const hostFiles = async (id) => {
    const files = await discover(id, { root, hostDir })
    sources[id] = { tree: files.filter((f) => f.source === 'tree').length, host: files.filter((f) => f.source === 'host').length }
    for (const f of files) if (f.shadows) shadowed.push({ category: id, name: f.name, tree: f.shadows, host: f.file })
    for (const u of files.unreadable ?? []) unreadable.push({ category: id, ...u })
    return documents(files)
  }

  const disabled = new Set(hostSettings({ root, hostDir }).harnesses.disabled)
  const disabledModels = new Map()
  for (const { file, data, hash, error } of await hostFiles('roster')) {
    if (error) throw error
    if (!validate(await validator(),'roster-model', data, file, errors)) continue
    if (disabled.has(data.harness)) { disabledModels.set(data.id, data.harness); continue }
    if (data.defaultEffort != null && !(data.efforts ?? []).includes(data.defaultEffort)) {
      err(errors, `defaultEffort "${data.defaultEffort}" is not in efforts`, file, '/defaultEffort')
      continue
    }
    if (roster.has(data.id)) { err(errors, `duplicate roster id "${data.id}"`, file, '/id'); continue }
    roster.set(data.id, { ...data, file, hash })
  }
  // Beside the entry, never in it: `hash` above is the entry's bytes, and a price is
  // no reason to start a new configuration group (docs/host-config.md). Nor is a bad
  // one a reason to stop a run: it only feeds estimates, so it is reported, and the
  // model's calls stay unknown.
  const unmatchedPricing = [], invalidPricing = []
  for (const { file, data, error } of await hostFiles('roster-pricing')) {
    if (error) { invalidPricing.push({ file, message: error.message }); continue }
    const problems = []
    if (!validate(await validator(), 'roster-pricing', data, file, problems)) {
      invalidPricing.push({ file, message: problems.map((e) => `${e.field ?? ''} ${e.message}`.trim()).join('; ') })
      continue
    }
    const entry = roster.get(data.id)
    if (entry) entry.pricing = data
    else if (!disabledModels.has(data.id)) unmatchedPricing.push({ id: data.id, file })
  }

  const dirs = (await fs.readdir(path.join(root, 'strategy-templates'), { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory()).map((e) => e.name).sort()
  for (const read of await documents(dirs.map(dir => ({ file: path.join(root, 'strategy-templates', dir, 'strategy.yaml') })))) {
    const { file } = read
    if (read.error) { err(errors, 'strategy.yaml missing', file, '/'); continue }
    if (!validate(await validator(),'strategy-template', read.data, file, errors)) continue
    if (projectOnlyTooling(read.data, file, errors)) continue
    const strategy = { ...read.data, dir: path.dirname(file), file, hash: read.hash, intents: new Map() }

    // Intents: prompt overlays the strategy offers. Each names the steps it
    // speaks to, and a step that does not exist in this strategy is an error
    // here rather than silence at run time.
    const stepIds = new Set()
    for (const phase of strategy.phases) for (const step of phase.loop ? phase.loop.steps : [phase.step]) if (step?.id) stepIds.add(step.id)
    const intents = await listFiles(path.join(strategy.dir, 'intents'), '.yaml')
    for (const iread of await documents(intents.map(name => ({ name, file: path.join(strategy.dir, 'intents', name) })))) {
      const { name, file: ifile } = iread
      if (iread.error) { err(errors, `unreadable intent: ${iread.error.message}`, ifile, '/'); continue }
      if (!validate(await validator(),'intent', iread.data, ifile, errors)) continue
      if (iread.data.id !== name.replace(/\.yaml$/, '')) { err(errors, `intent id "${iread.data.id}" does not match its file name`, ifile, '/id'); continue }
      const unknown = Object.keys(iread.data.guidance).filter((id) => !stepIds.has(id))
      if (unknown.length) { err(errors, `intent guidance names steps the strategy does not have: ${unknown.join(', ')}`, ifile, '/guidance'); continue }
      strategy.intents.set(iread.data.id, { ...iread.data, file: ifile, hash: iread.hash })
    }
    strategies.set(read.data.id, strategy)
  }

  for (const { file, data, hash, error } of await hostFiles('playbooks')) {
    if (error) throw error
    if (engineOnlyErrors(data, file, errors)) continue
    if (!validate(await validator(),'playbook', data, file, errors)) continue
    if (projectOnlyTooling(data, file, errors)) continue
    if (playbooks.has(data.id)) { err(errors, `duplicate playbook id "${data.id}"`, file, '/id'); continue }
    const tiers = [...tierErrors(data.checks?.target), ...modulesErrors(data.checks?.target)]
    for (const message of tiers) err(errors, message, file, '/checks/target')
    if (tiers.length) continue
    playbooks.set(data.id, { ...data, file, hash })
  }

  // Every module in harness/ except the shared helpers, which are not a runtime.
  const harnesses = (await listFiles(path.join(root, 'harness'), '.mjs')).map((f) => f.replace(/\.mjs$/, '')).filter((id) => !['shared', 'fence', 'config-guard', 'mcp-devpanel'].includes(id))  // helpers and the broker's MCP shim, not adapters

  // Per-project source and integration settings, optional.
  const projects = new Map()
  for (const { name, file, data, hash, error } of await hostFiles('projects')) {
    if (error) throw error
    if (!validate(await validator(),'project', data, file, errors)) continue
    const problems = infrastructureErrors(data.infrastructure)
    if (new Set((data.evidence ?? []).map(e => e.name)).size !== (data.evidence ?? []).length) problems.push('evidence names must be unique')
    const trees = treeProblems(data.workspace?.codingHeadTrees, data.workspace?.tooling?.mounts)
    for (const message of trees) err(errors, message, file, '/workspace/codingHeadTrees')
    if (trees.length) continue
    const mountProblems = targetErrors(data.workspace?.tooling?.mounts ?? [])
    for (const message of mountProblems) err(errors, message, file, '/workspace/tooling/mounts')
    if (mountProblems.length) continue
    for (const message of problems) err(errors, message, file, '/infrastructure')
    if (problems.length) continue
    const checkProblems = localChecksErrors(data)
    for (const message of checkProblems) err(errors, message, file, '/checks')
    if (checkProblems.length) continue
    if (data.id !== name.replace(/\.yaml$/, '')) { err(errors, `project id "${data.id}" does not match its file name`, file, '/id'); continue }
    projects.set(data.id, { ...data, file, hash })
  }

  // The module pool (runtime/module-pool.mjs): a framework names no framework itself,
  // and a hook reader belongs to a project whose modules tier declares collections.
  for (const project of [...projects.values()]) {
    const problems = []
    if (project.framework) {
      const framework = projects.get(project.framework)
      if (project.framework === project.id) problems.push('a project cannot be its own framework')
      else if (!framework) problems.push(`framework "${project.framework}" is not a configured project`)
      else if (framework.framework) problems.push(`framework "${project.framework}" names a framework itself (${framework.framework}); a pool has one framework`)
    }
    if (project.modulePool?.hookReader && !project.infrastructure?.testDrive?.modules?.collections) problems.push('modulePool.hookReader needs infrastructure.testDrive.modules: hooks are read for module pools')
    if (project.modulePool?.hookReader && project.framework) problems.push('modulePool.hookReader is declared on the framework, not on an instance')
    for (const message of problems) err(errors, message, project.file, project.framework ? '/framework' : '/modulePool')
    if (problems.length) projects.delete(project.id)
  }

  return { root, hostDir, unmatchedPricing, invalidPricing, roster, strategies, playbooks, harnesses, projects, errors, sources, shadowed, unreadable, disabledModels }
}

/** A project's source repository and integration branch, declared or defaulted. */
export async function projectConfig (projectId, { root = CONFIG_ROOT, projectPath }) {
  const cfg = await loadConfig({ root })
  const declared = cfg.projects.get(projectId) ?? null
  // Declared means both named and valid; a partial file is not a declaration.
  const complete = Boolean(declared?.sourceRepository && declared?.integrationBranch)
  return {
    id: projectId,
    sourceRepository: complete ? declared.sourceRepository : projectPath,
    integrationBranch: complete ? declared.integrationBranch : null,
    declared: complete,
    file: declared?.file ?? null,
    errors: cfg.errors.filter((e) => e.file && e.file.endsWith(`projects/${projectId}.yaml`)).map((e) => e.message)
  }
}
