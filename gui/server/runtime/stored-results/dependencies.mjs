// An optional extra condition on handing a record to the framework. Its own
// validity rule covers direct code and test dependencies. Here we retain the
// graph and input identities of all reachable modules, including cycles.
// A missing or unbound reading means "run it". No guessed dependencies.
import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// A host which declares a base reader opts into a separate cache for each
// service generation. Without a reading only a fresh test can provide evidence.
export const onStageBase = (closure, identity) => closure && identity ? digest([closure, identity]) : null

// Walk the same code and test edges for reuse (framework identities) and
// publication (source checksums). Include the root once, even through cycles.
function reachableFrom (dependencies) {
  if (dependencies?.state !== 'read' || !Array.isArray(dependencies.list)) return () => null
  const graph = new Map()
  for (const edge of dependencies.list) {
    if (!edge || typeof edge.module !== 'string' || typeof edge.dependsOn !== 'string' || !edge.module || !edge.dependsOn) return () => null
    if (!graph.has(edge.module)) graph.set(edge.module, new Set())
    graph.get(edge.module).add(edge.dependsOn)
  }
  return root => {
    const reachable = new Set([root])
    const rows = new Map()
    for (const name of reachable) {
      const children = [...(graph.get(name) ?? [])].sort()
      rows.set(name, children)
      for (const child of children) reachable.add(child)
    }
    return rows
  }
}

export function dependencyClosure ({ dependencies, contents }, checksums) {
  const reachable = reachableFrom(dependencies)
  return root => {
    const rows = reachable(root)
    if (!rows || !contents) return null
    const inputs = []
    for (const name of [...rows.keys()].sort()) {
      const reading = contents[name]
      if (!Object.hasOwn(checksums, name) || !checksums[name] || reading?.checksum !== checksums[name] ||
          typeof reading.identity !== 'string' || !reading.identity.trim()) return null
      inputs.push([name, reading.identity, rows.get(name)])
    }
    return digest(inputs)
  }
}

// Keep this evidence in the drive artifact, never in the framework's record.
// A known dependency without source bytes cannot qualify for publication.
export function publicationInputs ({ dependencies, projectPath, framework }, checksums) {
  const reachable = reachableFrom(dependencies)
  return root => {
    if (dependencies?.state !== 'read') return {}
    const rows = reachable(root)
    if (!rows) return { inputs: null }
    rows.delete(root)
    const inputs = []
    for (const name of rows.keys()) {
      if (!Object.hasOwn(checksums, name) || !checksums[name]) return { inputs: null }
      inputs.push([name, checksums[name]])
    }
    return { projectPath, inputs, ...(framework ? { framework } : {}) }
  }
}
