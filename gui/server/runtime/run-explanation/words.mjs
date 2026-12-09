// Wording helpers of the run explanation: how a drive, a check failure, a return, a budget and a consult read to people.
import { STRUCTURAL } from '../cleanup-barrier.mjs'
import { describeConflict } from '../source-merge.mjs'
import { countsForClosure } from '../modules-tier.mjs'
import { gateReason } from '../baseline-failures.mjs'
import { instanceWords } from '../instance-drive.mjs'

/** Whether the full drive reached the last revision of a run that ran out of rounds, from the record. */
export function driveWords (run) {
  const revision = run.revisions?.at(-1)?.fingerprint
  const entries = (run.checkHistory ?? []).filter((h) => h.revision === revision)
  const full = entries.filter((h) => countsForClosure(h)).at(-1)
  const smoke = entries.filter((h) => h.tier === 'smoke' || h.tier === 'targeted').at(-1)
  const smokeFailed = (smoke?.gating ?? smoke?.result) === 'failed'
  const earlier = smoke?.tier === 'targeted' ? 'targeted tier' : 'smoke'
  // The modules tier waits for approval, and the last round rejected the revision for findings of its own.
  if (run.driveNotRun?.reason === 'rejected-round') return ' The modules drive did not run on the last revision: its modules tier runs only on an approved revision (timing: approved), and the last round rejected it for findings of its own.'
  if (run.driveNotRun || full?.result === 'not-run') {
    if (run.workspace?.isolation === 'in-place') return ' No drive could run on the last revision: in-place work has no base plus patch to rebuild.'
    return run.driveNotRun?.reason === 'no-drive-configured' ? ' No drive could run on the last revision: this run has none configured.' : ' No drive could run on the last revision.'
  }
  if (full) {
    const outcome = full.gating ?? full.result
    return ` The full drive ran on the last revision${smokeFailed ? ` after its ${earlier} failed` : ''} and ${outcome === 'unavailable' ? 'was unavailable' : outcome}; the next round's brief carries its result.`
  }
  if (smokeFailed) return ` The full drive never ran on the last revision: its ${earlier} failed.`
  return smoke ? ' The full drive never ran on the last revision: its audit held blocking findings that do not wait for it.' : ''
}

/**
 * A run whose last audit held nothing but findings awaiting the drive, and that
 * drive did not pass: the reviewers were waiting on it, not disagreeing.
 */
export function awaitedDriveFailed (run) {
  const findings = run.outstandingFindings ?? []
  if (!findings.length || !findings.every((f) => f.awaitsCheck === true)) return null
  const revision = run.revisions?.at(-1)?.fingerprint
  const full = (run.checkHistory ?? []).filter((h) => h.revision === revision && countsForClosure(h)).at(-1)
  const outcome = full?.gating ?? full?.result
  if (!['failed', 'unavailable'].includes(outcome)) return null
  const check = (run.checkResults ?? []).filter((c) => c.revision === revision && countsForClosure(c)).at(-1)
  return { outcome, findings: findings.map((f) => f.id), timedOut: (check?.commands ?? []).filter((c) => c.timedOut).map((c) => c.id) }
}

export const ROLE = (role) => {
  if (!role) return 'an agent'
  if (role === 'coordinator') return 'the coordinator'
  if (role === 'operator') return 'the operator'
  const numbered = /^(auditor|verifier|analyser)-(\d+)$/.exec(role)
  if (numbered) return `${{ auditor: 'reviewer', verifier: 'verifier', analyser: 'analyst' }[numbered[1]]} ${numbered[2]}`
  return {
    author: 'the author', implementer: 'the implementer', worker: 'the worker', planner: 'the planner',
    auditor: 'the reviewer', investigator: 'the investigator', analyser: 'the analyst', 'release-operator': 'the release operator'
  }[role] ?? `the ${role.replace(/-/g, ' ')}`
}

export const Cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)

/** A turn's escaped descendants were not proved gone (cleanup-barrier.mjs). */
export function cleanupUnproved (run, open, kept) {
  const structural = open.some((e) => e.structural)
  const inPlace = run.workspace?.isolation === 'in-place'
  return { tone: 'warning', headline: 'Stopped: processes a turn started may still be running', kept,
    detail: `${structural ? `${Cap(STRUCTURAL)}.` : 'The scan for processes the turn left behind could not be completed, so nothing proves they are gone.'} Until that is settled the run's workspace goes to no one${inPlace ? ', and no in-place run of this project starts on its checkout' : ''}.`,
    cause: open.map((e) => `${ROLE(e.role)}: DEVPANEL_REAP_TAG=${e.tag}`).join('; '),
    next: structural
      ? 'Look for processes whose environment carries that tag (ps -E -ww -A -o pid=,command=), stop any you find, then Acknowledge cleanup, saying what you checked.'
      : 'Resume proves the cleanup first and stops what it finds. If it cannot, look for processes whose environment carries that tag, stop them, then Acknowledge cleanup, saying what you checked.' }
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * What a source delivery's three-way merge did (source-merge.mjs), for people:
 * `merged` names the paths merged with edits in the project and says that no
 * check ran on the merged bytes; `conflicts` names each conflicting path with
 * its lines. Either is null when there is nothing to say. result.md uses it too.
 */
export function mergeSummary (delivery) {
  const merged = (delivery?.merged ?? []).filter((m) => m.applied !== false && !m.identical)
  const notWritten = (delivery?.merged ?? []).filter((m) => m.applied === false).length
  const unchecked = delivery?.mergeCheck?.ran === false ? ` No check ran on the merged bytes (merged tree ${delivery.mergedFrom}).` : ''
  return {
    merged: merged.length ? `Merged three-way with edits in the project: ${merged.map((m) => `${m.path} (${plural(m.hunks, 'hunk')})`).join(', ')}.${unchecked}` : null,
    conflicts: delivery?.conflicts?.length
      ? `Conflicts with edits in the project: ${delivery.conflicts.map(describeConflict).join('; ')}.${notWritten ? ` ${plural(notWritten, 'other path')} would merge cleanly, but nothing was written.` : ' Nothing was written.'}`
      : null
  }
}

export const firstLine = (text, max = 300) => {
  const line = String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export const BUDGET = { maxSteps: 'turn limit', maxTokens: 'token limit', wallClockMinutes: 'time limit', maxCostUsd: 'cost limit' }

/** The budget that ran out, judged from the record; null when none plainly did. */
export function spentBudget (run) {
  const limits = run.budgets?.limits ?? {}
  const used = run.budgets?.used ?? {}
  if (limits.maxSteps && (used.steps ?? 0) >= limits.maxSteps) return 'maxSteps'
  if (limits.maxTokens && (used.tokens ?? 0) >= limits.maxTokens) return 'maxTokens'
  if (limits.maxCostUsd && (used.costUsd ?? 0) >= limits.maxCostUsd) return 'maxCostUsd'
  if (limits.wallClockMinutes) return 'wallClockMinutes'
  return null
}

/** The latest valid closure confirmation among the outputs we were given. */
export function latestConfirmation (outputs) {
  const entries = Object.entries(outputs ?? {})
    .filter(([, o]) => o?.valid && o.contract === 'closureConfirmation')
    .sort(([a], [b]) => Number(a) - Number(b))
  return entries.at(-1)?.[1]?.output ?? null
}

/**
 * Which check failures stopped a run: the new ones by name, beside how many
 * the unchanged base has too; or why the base comparison could not be made.
 * Without a comparison (older records), the failing required commands.
 */
export function checkFailureWords (failures, commands = []) {
  const name = (x) => x.test === '(command)' ? x.command : `${x.command}: ${x.test}`
  if (failures?.verdict === 'new-failures') {
    const known = failures.baselineKnown?.length ?? 0
    return `New failures: ${failures.newFailures.map(name).join(', ')}.${known ? ` ${plural(known, 'other failure')} also ${known === 1 ? 'occurs' : 'occur'} on the unchanged project and did not count.` : ''} `
  }
  if (failures?.verdict === 'not-made') return `The failures could not be compared with the unchanged project, so none counts as inherited: ${failures.reason}. `
  const failed = commands.filter((c) => c.required !== false && !c.passed).map((c) => c.id)
  return failed.length ? `Failing: ${failed.join(', ')}. ` : ''
}

/** Which selftests stopped a run: the new ones by name, or why they could not be compared. */
/** What gated a modules drive, in the gate's own words: it has no base comparison for the other helpers to read. */
export function modulesWords (check, run) {
  const why = check?.tier === 'modules' ? gateReason(check, run) : null
  const instance = instanceWords(check)
  return `${why ? `${why[0].toUpperCase()}${why.slice(1)}. ` : ''}${why && instance ? `${instance} ` : ''}`
}

export function selftestWords (selftest) {
  if (selftest?.verdict === 'new-failures') {
    const known = selftest.baselineKnown?.length ?? 0
    return `New selftest failures: ${selftest.newFailures.map((x) => x.test).join(', ')}.${known ? ` ${plural(known, 'other selftest failure')} also ${known === 1 ? 'occurs' : 'occur'} on the unchanged project and did not count.` : ''} `
  }
  // Not a regression: the unchanged project's own selftest run stopped early, so there was nothing to compare with.
  if (selftest?.verdict === 'not-made' && selftest.baseUnfinished) return `Inconclusive, not a regression: the unchanged project's selftest run did not finish, so the candidate's selftest failures could not be judged new or inherited (${selftest.reason}). `
  if (selftest?.verdict === 'not-made') return `The selftest failures could not be compared with the unchanged project, so none counts as inherited: ${selftest.reason}. `
  return ''
}

/** What the engine's automatic returns to the author did, in one sentence, or ''. */
export function returnWords (run) {
  const returns = run.closureReturns ?? []
  if (!returns.length) return ''
  return `The engine returned it to the author ${returns.length === 1 ? 'once' : `${returns.length} times`} after closure (${[...new Set(returns.flatMap((r) => r.criteria.map((c) => c.id)))].join(', ')}).`
}

/** Why an unmet confirmation stayed with the operator instead of going back to the author. */
export function notReturnedWords (reason) {
  if (!reason) return ''
  if (reason === 'bound-reached') return 'It was not returned to the author again: the engine returns a run at most twice.'
  const [id, kind] = reason.split(': ')
  if (kind === 'unclassified') return `It was not returned to the author: ${id} is unmet without a classification.`
  if (['live-checkout', 'owner-gate', 'authorization', 'requirement-conflict'].includes(kind)) return `It was not returned to the author: ${id} is a matter for you (${kind.replace('-', ' ')}).`
  return `It was not returned to the author: ${reason}.`
}

/** Why a single seat got no further turn for a failed check or an unfinished task (engine.workerReturn), and how many it had. */
export function workerNotReturnedWords (run) {
  const had = run.workerReturns?.length ?? 0
  const reason = run.closure?.workerNotReturned
  const before = had ? `The engine had returned it to the agent ${had === 1 ? 'once' : `${had} times`}. ` : ''
  if (!reason) return before.trim()
  return `${before}${reason === 'bound-reached' ? 'It was not returned again: the engine returns a single seat\'s work at most twice.' : `It was not returned to the agent: ${reason}.`}`
}

/** How often a delivery conflict went back to the author, and why this one did not (engine.returnFromDelivery). */
export function deliveryNotReturnedWords (run) {
  const had = run.deliveryReturns?.length ?? 0
  const reason = run.closure?.deliveryNotReturned
  const before = had ? ` The engine had returned a delivery conflict to the author ${had === 1 ? 'once' : `${had} times`} in this run.` : ''
  if (!reason) return before
  return `${before} ${reason === 'bound-reached' ? 'It was not returned again: the engine returns a delivery conflict at most twice.' : `It was not returned to the author: ${String(reason).replace(/\.$/, '')}.`}`
}

/** What a finding cites, as comparable names: its criterion, and the file of its location. A finding citing neither names nothing. */
function findingNames (f) {
  const names = []
  const criterion = typeof f.criterion === 'string' ? f.criterion.trim().replace(/\s+/g, ' ') : ''
  if (criterion) names.push({ key: `criterion:${criterion.toLowerCase()}`, label: criterion })
  const location = typeof f.location === 'string' ? f.location.trim() : ''
  if (location) {
    const first = location.split(/[\s,;]+/)[0]
    const area = /[/.]/.test(first) ? first.replace(/^\.\//, '').replace(/(:\d.*|#L\d.*)$/, '') : location.replace(/\s+/g, ' ')
    names.push({ key: `area:${area.toLowerCase()}`, label: area })
  }
  return names
}

/*
 * What the findings new since the first raise keep naming. A review pass is
 * the (phase, round) its review steps ran in, consecutively, so a restart that
 * reuses a round number is another pass; a seat's last valid report in a pass
 * counts, as in run-metrics. A finding is new where its slug (the id after the
 * seat prefix) first appears in the run. A name is kept when new findings of at
 * least two passes cite it, and at least half of the citing new findings since
 * the first raise are among them. Findings citing nothing count neither way.
 */
export function keptNames (run, outputs, since) {
  const passes = []
  let previous = null
  for (const s of run.steps ?? []) {
    const out = outputs[s.number]
    if (!out?.valid || out.contract !== 'reviewResult') continue
    const key = `${s.phase}:${s.round}`
    if (key !== previous) passes.push({ after: Date.parse(s.startedAt) >= since, seats: new Map() })
    previous = key
    passes.at(-1).seats.set(s.role, out.output?.findings ?? [])
  }
  const seen = new Set()
  const named = new Map()
  let citing = 0
  passes.forEach(({ after, seats }, pass) => {
    for (const [seat, findings] of seats) {
      for (const f of findings) {
        if (!f?.id) continue
        const slug = String(f.id).replace(new RegExp(`^${seat}-`, 'i'), '').toLowerCase()
        if (seen.has(slug)) continue
        seen.add(slug)
        const names = findingNames(f)
        if (after && names.length) citing++
        for (const { key, label } of names) {
          if (!named.has(key)) named.set(key, { key, label, passes: new Set(), since: 0 })
          named.get(key).passes.add(pass)
          if (after) named.get(key).since++
        }
      }
    }
  })
  return [...named.values()].filter((n) => n.passes.size >= 2 && n.since > 0 && n.since * 2 >= citing)
    .sort((a, b) => b.since - a.since || (a.key < b.key ? -1 : 1)).map((n) => n.label)
}

export const count = (list, one, many = `${one}s`) => `${(list ?? []).length} ${(list ?? []).length === 1 ? one : many}`

/** How the full verification's interruption reads: a Stop, its wait bound, or a restart (its own recover()). */
export function interruptionWords (c) {
  const i = c.interruption
  if (i?.reason === 'stopped') return `Stopped${i.by ? ` by ${i.by}` : ''} at ${i.at ?? 'an unknown time'}`
  if (i?.reason === 'wait-bound') return `It reached its wait bound of ${i.boundMinutes ?? '?'} minutes while waiting for ${i.label ?? 'work in flight'}`
  if (c.ownerLost || c.error) return 'The panel stopped before the cycle ended'
  return 'It was interrupted'
}

/**
 * The answers a paused run already holds (operator decision steps), so whoever
 * reads the pause sees what was decided before: the same question asked again
 * says so, and earlier answers are named, the last three, newest last.
 */
/** The consult panel's question for a person (pause.brief, a triage question's brief), as text. */
export function briefWords (brief) {
  if (!brief?.question) return null
  return [brief.question, brief.why ? `Why it matters: ${brief.why}` : null,
    brief.options?.length ? ['Options:', ...brief.options.map((o) => `- ${o.label}: ${o.consequence}`)].join('\n') : null,
    brief.recommendation ? `Recommended: ${brief.recommendation}` : null].filter(Boolean).join('\n\n')
}

/** What the consult panel did before a person was asked (pause.consult). */
export function panelWords (consult) {
  if (!consult) return null
  if (consult.outcome === 'escalated') return `The consult panel was asked first and did not settle it${consult.reason ? ` (${consult.reason})` : ''}; what each said is with the question.`
  return `The consult panel could not be asked first${consult.reason ? `: ${consult.reason}` : ''}.`
}

export function answeredWords (run) {
  const answers = (run.steps ?? []).filter((s) => s.role === 'operator' && s.decision)
  if (!answers.length) return null
  const say = (s) => `step ${s.number} — "${firstLine(s.decision.answer, 200)}"${s.decision.actor ? ` (by ${s.decision.actor}${s.decision.at ? `, ${s.decision.at}` : ''})` : ''}`
  const same = run.pause?.key ? answers.filter((s) => s.decision.key === run.pause.key).at(-1) : null
  if (same) return `This question was already answered: ${say(same)}.`
  return `Answered earlier in this run: ${answers.slice(-3).map(say).join('; ')}.`
}
