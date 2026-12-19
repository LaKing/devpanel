import { CREATE_ID } from './instance-drive.mjs'

// A quick deployment or a new golden copy can land between two creates, even
// on one host. Read the host's create output before the command preview is
// shortened. A generic instance provider need not issue either marker.
export function stageInputs (stdout) {
  let release, created
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('base release ')) {
      const match = /^base release ([0-9a-f]{12}|[0-9a-f]{64}):/.exec(line)
      if (!match || release) return { invalid: true }
      release = match[1]
    }
    if (line.startsWith('stage-instance: created ')) {
      const match = /^stage-instance: created (\S+) at (.+?) from .+ \(golden ([^,()\s]+), ([0-9]+) shared read-only paths\)$/.exec(line)
      if (!match || created) return { invalid: true }
      const [, name, root, golden, shared] = match
      created = { name, root, golden, shared }
    }
  }
  if (release || created) return { ...(release ? { release } : {}), ...created }
}

function inputsOf (check) {
  const create = check.commands?.findLast(c => c.id === CREATE_ID)
  const inputs = create?.stageInputs
  if (!inputs) return {}
  if (!create.passed || inputs.invalid) return null
  if (inputs.golden && (inputs.name !== check.stageInstance?.name || inputs.root !== check.stageInstance?.root)) return null
  return inputs
}

export function sameStageInputs (primary, sibling) {
  const a = inputsOf(primary)
  const b = inputsOf(sibling)
  return Boolean(a && b && a.release === b.release && a.golden === b.golden && a.shared === b.shared)
}
