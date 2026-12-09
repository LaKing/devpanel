// Consult part: reading and validating a seat's opinion.
import fs from 'node:fs/promises'
import path from 'node:path'
import Ajv2020 from 'ajv/dist/2020.js'
import { bareObjects, fencedObjects } from '../../runtime/structured-output.mjs'

export function opinionsPart (cs) {
  async function opinionProblem (value) {
    if (!cs.validateOpinion) {
      const ajv = new Ajv2020({ allErrors: true, strict: false })
      cs.validateOpinion = ajv.compile(JSON.parse(await fs.readFile(path.join(cs.root, 'schemas', 'consult-opinion.schema.json'), 'utf8')))
    }
    return cs.validateOpinion(value) ? null : cs.validateOpinion.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')
  }

  /** The opinion in a reply, or what is wrong with it. */
  async function readOpinion (text, { options, brief }) {
    const found = [...fencedObjects(text), ...bareObjects(text)].map((c) => c.value).filter((v) => v && typeof v.verdict === 'string')
    if (!found.length) return { problem: 'it held no JSON object with a "verdict"' }
    const opinion = found.at(-1)
    const problem = await opinionProblem(opinion)
    if (problem) return { problem }
    if (brief && opinion.verdict !== 'owner') return { problem: 'this question is reserved to a person: the verdict must be "owner"' }
    if (opinion.verdict === 'answer' && opinion.choice !== 'other' && !options.some((o) => o.key === opinion.choice)) {
      return { problem: `"${opinion.choice}" is not one of the option keys (${[...options.map((o) => o.key), 'other'].join(', ')})` }
    }
    return { opinion }
  }

  return { readOpinion }
}
