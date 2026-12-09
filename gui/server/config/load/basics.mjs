// Basics of configuration loading: the config root, the error, schema validators, and reading YAML files.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { DEFAULT_CONFIG_ROOT } from '../host-config.mjs'

export const CONFIG_ROOT = DEFAULT_CONFIG_ROOT

const SCHEMA_NAMES = [
  'harness-capabilities', 'roster-model', 'roster-pricing', 'strategy-template', 'intent',
  'playbook', 'agent-outputs', 'revision-fingerprint', 'run', 'lock', 'project'
]

// Only these strategy paths may be overridden by a playbook. Anything else is a
// hard error: an override is a narrow dial, not a way to rewrite the algorithm.
export const OVERRIDE_ALLOW = /^[a-z0-9-]+\.maxRounds$/

export const REQUIREMENT_RANK = { none: 0, optional: 1, required: 2 }

/*
 * The seat-access policy step new runs resolve under. `hygiene: 1` (Phase 0b):
 * worker seats get an allow-listed environment and stated CLI settings instead
 * of the operator's (see harness/shared.mjs childEnvironment and the adapters).
 * `selection: 1` (Phase 0c, snapshot selection v1): materialized links carry
 * their owner's selection, targets are authorized, exclusions hold for every
 * base policy (runtime/selection.mjs).
 * `repository: 1` (Phase 0d): the run's work tree has its own engine and worker
 * Git directories under the run (engine-git.mjs), a commit candidate is
 * published into the source atomically and integration merges its
 * translation onto the source base (runtime/publication.mjs).
 */
export const FENCE_POLICY = Object.freeze({ hygiene: 1, selection: 1, namespace: 1, repository: 1 })

// Top-level fields of each agent-output contract, used to validate context refs
// such as steps.triage.output.acceptanceCriteria.
export const OUTPUT_FIELDS = {
  triageBrief: ['targetRole', 'prompt'],
  triageDisposition: ['disposition', 'reasoning', 'response', 'issues', 'size', 'sizeReason', 'affectedModules', 'autonomy'],
  releaseAssessment: ['summary','verdict','findings','openQuestions','observations'],
  investigationResult: ['summary', 'findings', 'openQuestions'],
  reportDisposition: ['disposition', 'reasoning', 'response', 'issues'],
  triageResult: ['fit', 'issuePresent', 'reasoning', 'acceptanceCriteria', 'concerns', 'suggestion', 'autonomy'],
  handoff: ['targetRole', 'prompt', 'rationale', 'mustAddress', 'assumptions'],
  authorArtifact: ['summary', 'basedOnRevision', 'resolves', 'notes', 'diagnosticDrive'],
  documentArtifact: ['summary', 'resolves', 'openQuestions', 'notes'],
  reviewResult: ['verdict', 'artifactRevision', 'findings', 'priorFindings'],
  closureConfirmation: ['satisfied', 'revision', 'criteria', 'reasoning', 'residualRisks']
}

export class ConfigError extends Error {
  constructor (message, { file = null, path: field = null } = {}) {
    super(message)
    this.file = file
    this.field = field
  }
  toJSON () { return { message: this.message, file: this.file, field: this.field } }
}

export const err = (list, message, file, field) => { list.push(new ConfigError(message, { file, path: field }).toJSON()) }

export function sha256 (text) {
  return 'sha256:' + crypto.createHash('sha256').update(text).digest('hex')
}

export function deepFreeze (value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

// --- schema plumbing -------------------------------------------------------

// Keyed by root AND by the contents of that root's schemas: two roots must never
// share a compiled validator, and editing a schema in place must not be masked by
// a stale cache entry.
const validators = new Map()

export async function getValidator (root = CONFIG_ROOT) {
  const sources = []
  for (const name of SCHEMA_NAMES) {
    sources.push(await fs.readFile(path.join(root, 'schemas', `${name}.schema.json`), 'utf8'))
  }
  // The schemas' bytes decide, not where they were read: a compile costs far more than this read.
  const key = sha256(sources.join('\u0000'))

  if (!validators.has(key)) {
    const ajv = new Ajv2020({ allErrors: true, strict: false })
    addFormats(ajv)
    for (const source of sources) ajv.addSchema(JSON.parse(source))
    validators.set(key, ajv)
  }
  return validators.get(key)
}

export const schemaId = (name) => `https://devpanel/schemas/${name}.schema.json`

// Parsing is most of a load (seven tenths, measured) and the same bytes parse to the same data, so one parse is kept
// per file and reused while the file's hash is the same. Every read gets its own copy: callers extend what they read.
const parsed = new Map()

export async function readYaml (file) {
  const text = await fs.readFile(file, 'utf8')
  const hash = sha256(text)
  let known = parsed.get(file)
  if (known?.hash !== hash) parsed.set(file, known = { hash, data: YAML.parse(text) })
  return { data: structuredClone(known.data), hash }
}

export function validate (ajv, name, data, file, errors, field = '') {
  const check = ajv.getSchema(schemaId(name))
  if (check(data)) return true
  for (const e of check.errors) {
    err(errors, e.message ?? 'invalid', file, (field + (e.instancePath || '')) || '/')
  }
  return false
}

export async function listFiles (dir, ext) {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith(ext)).sort()
  } catch {
    return []
  }
}
