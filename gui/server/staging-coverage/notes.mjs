// Coverage notes: what a release writes on the issues it carried, and the receipts that make it happen once.
import fs from 'node:fs/promises'
import path from 'node:path'
import { writeJson } from '../runtime/persistence.mjs'
import { stagedReleasePassed } from '../runtime/run-result.mjs'
import { ENDED, NAMES_IN_WORDS, delivery, execTar } from './content.mjs'
import { readOperationFiles } from './readers.mjs'

/** The named runs in words, for the run's explanation and notes. */
const listed = (names) => `${names.slice(0, NAMES_IN_WORDS).map(delivery).join(', ')}${names.length > NAMES_IN_WORDS ? ` and ${names.length - NAMES_IN_WORDS} more` : ''}`

function group (entries) {
  const byIssue = new Map()
  for (const entry of entries) byIssue.set(entry.issueId, [...(byIssue.get(entry.issueId) ?? []), entry])
  return byIssue
}

/**
 * A release's receipt, wherever its issue is: in its folder, or, once packed, in the
 * file kept beside its bundle (which stays as verified), falling back to the copy
 * packed inside it. What that copy said is kept beside it too, so a later start
 * does not unpack the bundle again.
 */
function receiptHome ({ project, issue, issues, rel, ref, source }) {
  // The store places a receipt where its run or operation is recorded, under that place's lock,
  // and fills the packed cache only while the bundle is there (issues.js writeCoverageReceipt).
  if (issues.writeCoverageReceipt) {
    const write = (receipt) => issues.writeCoverageReceipt(project, issue.id, { source, rel, ref, receipt })
    if (!issue.packed) return { write, read: () => fs.readFile(path.join(issue.path, rel), 'utf8').then(JSON.parse).catch(() => null) }
    return {
      write,
      read: () => issues.fillPackedReceipt(project, issue.id, { rel, ref, read: () => execTar(['-xzOf', issue.location, `${issue.id}/${rel}`]).then(JSON.parse).catch(() => null) })
    }
  }
  if (!issue.packed) {
    const file = path.join(issue.path, rel)
    return { read: () => fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null), write: (receipt) => writeJson(file, receipt) }
  }
  const side = issues.packedReceiptsFile(project, issue.id)
  const kept = () => fs.readFile(side, 'utf8').then(JSON.parse).catch(() => ({}))
  const write = async (receipt) => writeJson(side, { ...await kept(), [ref]: receipt })
  return {
    write,
    async read () {
      const all = await kept()
      if (ref in all) return all[ref]
      const packed = await execTar(['-xzOf', issue.location, `${issue.id}/${rel}`]).then(JSON.parse).catch(() => null)
      await write(packed)
      return packed
    }
  }
}

const runReceipt = (args, runId) => receiptHome({ ...args, rel: `runs/${runId}/staging-coverage-notes.json`, ref: runId, source: { kind: 'run', runId } })

const operationReceipt = (args, id) => receiptHome({ ...args, rel: `operations/staging-coverage-notes-${id}.json`, ref: id, source: { kind: 'operation', operationId: id } })

/**
 * One note per issue, under a key, so a replay or a later end rewrites it; the
 * receipt says what is still owed. A resume writes only that: an issue whose note
 * is written is left alone.
 */
async function writeNotes ({ project, issues, key, home, notesFor, resume = false }) {
  const receipt = resume ? (await home.read()) ?? {} : {}
  for (const [issueId, text] of notesFor) {
    if (['written', 'gone'].includes(receipt[issueId]?.state)) continue
    try {
      const written = await issues.createEngineNote(project, issueId, { name: 'staging-coverage', text, invocationId: key })
      receipt[issueId] = { state: 'written', where: written.where }
    } catch (error) {
      receipt[issueId] = error.status === 404 ? { state: 'gone' } : { state: 'failed', reason: error.message }
    }
  }
  await home.write(receipt)
  return receipt
}

const notesOwed = async (home) => {
  const receipt = await home.read()
  return !receipt || Object.values(receipt).some((r) => r.state === 'failed')
}

/** The notes of a staging release, once the run has ended; on a later end the same notes say the new outcome. */
export async function writeRunCoverageNotes ({ project, issue, run, issues, resume = false }) {
  const coverage = run?.release?.coverage
  if (!coverage || coverage.error || !issues?.createEngineNote || run.release.tactic !== 'staging' || !ENDED.includes(run.status)) return null
  const passed = stagedReleasePassed(run.release, run)
  const link = `/projects/${project}/${issue.id}?run=${run.runId}`
  const outcome = passed ? 'passed' : `did not pass (release ${run.release.status}, run ${run.status})`
  const restore = run.release.status === 'rolled-back' ? ' The configured automatic restore ran and was verified.'
    : run.release.status === 'recovery-required' ? ' Staging needs recovery: the restore did not complete or was not available.' : ''
  const covered = group(coverage.covered ?? [])
  const unsure = group((coverage.indeterminate ?? []).filter((e) => e.firstNamed || !passed))
  const notesFor = new Map()
  for (const issueId of new Set([...covered.keys(), ...unsure.keys()])) {
    notesFor.set(issueId, [
      `# Staging release ${passed ? 'passed' : 'failed'}`, '',
      `[Release run ${run.runId}](${link}) on issue ${issue.id}: ${outcome}.${restore}`, '',
      ...(covered.has(issueId) ? [`Its snapshot carried this issue's delivered ${covered.get(issueId).length === 1 ? 'run' : 'runs'}: ${listed(covered.get(issueId))}.`, ''] : []),
      ...(unsure.has(issueId) ? [`Indeterminate, so not covered: ${unsure.get(issueId).map((e) => `\`${e.runId}\` (${e.reason})`).join(', ')}.`, ''] : []),
      ...(passed ? [] : ['The failure is attributed to every issue this release carried. No issue is chosen for the follow-up: the supervisor or an operator decides.'])
    ].join('\n').trimEnd())
  }
  return writeNotes({ project, issues, key: `staging-coverage:${run.runId}`, home: runReceipt({ project, issue, issues }, run.runId), notesFor, resume })
}

/** The notes of one `deploy_staging`: a green one first-named runs only, a red one every candidate, since nothing shows which it carried. */
export async function writeDeploymentNotes ({ project, issue, operation, issues, resume = false }) {
  const coverage = operation?.coverage
  if (!issues?.createEngineNote || !coverage || coverage.error || !operation.id) return null
  const passed = operation.status === 'completed'
  const reservations = await (issue.packed ? execTar(['-xzOf', issue.location, `${issue.id}/.step-reservations.json`]) : fs.readFile(path.join(issue.path, '.step-reservations.json'), 'utf8')).then(JSON.parse).catch(() => [])
  const report = reservations.find?.((r) => r?.invocationId === `staging-deployment:${operation.id}`)
  const notesFor = new Map()
  for (const [issueId, entries] of group(coverage.indeterminate.filter((e) => e.firstNamed || !passed))) {
    notesFor.set(issueId, [
      `# Shared staging deployment ${passed ? 'completed' : `did not complete (${operation.status})`}`, '',
      `[Deployment ${operation.id}](/projects/${project}/${issue.id}) on issue ${issue.id}${report ? `, report in step ${report.folder}` : ''}.`, '',
      `What it deployed is unproven: its saved commands leave no shipped bytes to compare. Only a staging release (a Deployment run in the staging environment) can clear these runs: ${entries.map((e) => `\`${e.runId}\` (the development checkout ${e.checkout?.before === 'held' ? 'held' : e.checkout?.before === 'differs' ? 'differed from' : 'could not be compared with'} its bytes before the commands)`).join(', ')}.`,
      ...(passed ? [] : ['', 'The failure is attributed to every run listed for it. No issue is chosen for the follow-up: the supervisor or an operator decides.'])
    ].join('\n'))
  }
  return writeNotes({ project, issues, key: `staging-coverage:${operation.id}`, home: operationReceipt({ project, issue, issues }, operation.id), notesFor, resume })
}

/**
 * At startup: notes a crash or a failed write lost, for what has settled. Given a
 * run, that run's; otherwise every deployment attempt of the issue, a retry's
 * archived ones too. An operation still `running` may be a CLI's; its replay writes them.
 */
export async function resumeCoverageNotes ({ project, issue, run = null, issues }) {
  if (!issues?.createEngineNote) return
  if (run) {
    if (run.release?.coverage && await notesOwed(runReceipt({ project, issue, issues }, run.runId))) await writeRunCoverageNotes({ project, issue, run, issues, resume: true })
    return
  }
  const operations = issue.packed ? await issues.packedOperations(project, issue.id) : await readOperationFiles(issue)
  for (const operation of operations) {
    if (!operation?.coverage || !operation.id || operation.status === 'running') continue
    if (await notesOwed(operationReceipt({ project, issue, issues }, operation.id))) await writeDeploymentNotes({ project, issue, operation, issues, resume: true })
  }
}

/** The same for a release issue archived since, packed or not: its bundle is only read. */
export async function resumeArchivedCoverageNotes ({ project, issue, issues }) {
  if (!issues?.createEngineNote) return
  for (const run of await issues.readRunRecords(project, issue.id)) {
    if (run.release?.coverage) await resumeCoverageNotes({ project, issue, run, issues })
  }
  await resumeCoverageNotes({ project, issue, issues })
}
