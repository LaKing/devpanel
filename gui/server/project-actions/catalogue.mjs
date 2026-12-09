// Project actions: which actions a project has: its checkpoint script, the declared ones, and what each says it does.
import fs from 'node:fs/promises'
import path from 'node:path'
import { projectPath as projectDir, projectsRoot } from '../project-path.mjs'
import { hostSettings } from '../config/host-settings.mjs'
import { ISSUES_DIR, fail, assertProject, listOperations } from './store.mjs'

const DEFAULT_TIMEOUT_SECONDS = 600

/*
 * What an action does to the checkout, declared and never inferred.
 *
 * `commit-checkout` says: this action commits the checkout, and does nothing
 * else that someone asking for an uncommitted checkout to be committed would
 * not expect. Nothing else is declared, and a script's name declares nothing at
 * all — a checkpoint.sh may version, push to a remote, restart a service or deploy,
 * and the registry only ever proved that the file exists. An action without a
 * declared effect is one an operator runs deliberately, never one an agent may
 * decide to run on its own reasoning.
 */
export const ACTION_EFFECTS = ['commit-checkout']

const declaredEffect = (value) => ACTION_EFFECTS.includes(value) ? value : null

/**
 * `# DEVPANEL key: value` header lines. An installation whose scripts already
 * carry another marker word (an editor's own convention) names it in the host
 * settings' projectActions.headerMarkers; DEVPANEL is always read.
 */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function parseScriptHeader (text, markers = hostSettings().projectActions.headerMarkers) {
  const header = {}
  const pattern = new RegExp(`^#\\s*(?:${markers.map(escapeRegex).join('|')})\\s+([a-z]+):\\s*(.*?)\\s*$`, 'i')
  for (const line of text.split('\n').slice(0, 30)) {
    const m = pattern.exec(line)
    if (m) header[m[1].toLowerCase()] = m[2]
  }
  return header
}

/**
 * Every action a project offers: the built-in `checkpoint` (when checkpoint.sh exists) and
 * whatever `projects/<id>.yaml` declares. A declared action with the built-in's
 * id replaces it, so a project can say exactly how it is checkpointed.
 */
export async function listProjectActions (project, { root, projectsDir = projectsRoot(), issuesDir = ISSUES_DIR() } = {}) {
  assertProject(project)
  const projectPath = projectDir(project, projectsDir)
  let stat
  try { stat = await fs.stat(projectPath) } catch { throw fail('no such project', 404) }
  if (!stat.isDirectory()) throw fail('no such project', 404)

  const boilerplate = await fs.stat(path.join(projectPath, '@boilerplate')).then((s) => s.isDirectory()).catch(() => false)
  const actions = new Map()

  const checkpointScript = path.join(projectPath, 'checkpoint.sh')
  const checkpointText = await fs.readFile(checkpointScript, 'utf8').catch(() => null)
  if (checkpointText !== null) {
    const header = parseScriptHeader(checkpointText, hostSettings(root ? { root } : {}).projectActions.headerMarkers)
    actions.set('checkpoint', {
      id: 'checkpoint',
      label: header.cmd || 'Checkpoint',
      hint: header.hint || 'Increment the version, commit and publish the checkout with checkpoint.sh',
      icon: header.icon || null,
      effect: declaredEffect(header.effect),
      run: 'bash ./checkpoint.sh',
      cwd: projectPath,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      source: 'checkpoint.sh',
      builtin: true
    })
  }

  const { loadConfig } = await import('../config/load.mjs')
  const config = await loadConfig(root ? { root } : {})
  const errors = config.errors.filter((e) => e.file?.endsWith(`/projects/${project}.yaml`))
  if (errors.length) throw fail(errors.map((e) => e.message).join('; '), 422)
  const environment = config.projects.get(project)?.actionEnvironment ?? []
  if (actions.has('checkpoint')) actions.get('checkpoint').environment = environment
  for (const declared of config.projects.get(project)?.actions ?? []) {
    actions.set(declared.id, {
      id: declared.id,
      label: declared.label || declared.id,
      hint: declared.hint || '',
      icon: null,
      effect: declaredEffect(declared.effect),
      run: declared.run,
      cwd: projectPath,
      timeoutSeconds: declared.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      source: `projects/${project}.yaml`,
      environment,
      builtin: false
    })
  }

  const recent = await listOperations(project, { issuesDir, limit: 20 })
  const running = recent.find((o) => o.status === 'running') ?? null
  return {
    project,
    boilerplate,
    checkpointRequired: boilerplate,
    actions: [...actions.values()].map((a) => ({ ...a, last: recent.find((o) => o.action === a.id) ?? null })),
    running
  }
}
