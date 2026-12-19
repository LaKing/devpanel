/*
 * Configuration loading. Filesystem and validation only — nothing here invokes a
 * harness, so a preview works offline. Capability probing lives in preflight.mjs.
 *
 * The output is one immutable, fully resolved playbook. Every failure carries the
 * source file and the field that caused it.
 *
 * Kept in parts under load/; every name exported from here still is.
 */
export { readYaml, CONFIG_ROOT, FENCE_POLICY, ConfigError, getValidator, schemaId } from './load/basics.mjs'
export { ENGINE_ONLY, engineOnlyRefusal } from './load/engine-only.mjs'
export { loadConfig, projectConfig } from './load/read.mjs'
export { resolvePlaybook, allowedRootErrors } from './load/resolve.mjs'
