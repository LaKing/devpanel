// The explanation of a run that failed: at launch or in a turn.
import { resumeUnavailable } from '../run-control.mjs'
import { ROLE, plural, firstLine } from './words.mjs'

/**
 * A launch refusal is recorded as the refusal text itself. The common ones are
 * about the project checkout, and each has a known remedy.
 */
function launchFailure (text) {
  const raw = String(text ?? '')
  let m
  if ((m = /requires a clean checkout, but (\d+) tracked path/.exec(raw))) {
    return {
      headline: "Couldn't start: the project has uncommitted changes",
      detail: `${plural(Number(m[1]), 'file')} in the project differ from its last commit, and this project is set to start runs from the last commit only.`,
      next: 'Commit the changes (the Push action on the project page), or set the project to start runs from the working tree as it is.'
    }
  }
  if (/symlink\(s\) in the checkout point outside it/.test(raw)) {
    const link = /\(([^()]*->[^()]*)\)/.exec(raw)?.[1]
    return {
      headline: "Couldn't start: a link in the project points outside it",
      detail: `${link ? `${link}: a` : 'A'}n agent writing through such a link would change files outside the project.`,
      next: "Set the project's symlink policy to copy the link targets (materialize) or to allow them."
    }
  }
  if ((m = /unsupported (?:tracked )?source entry: (.+)$/m.exec(raw))) {
    return {
      headline: "Couldn't start: the project holds something a run can't copy",
      detail: `${m[1].trim()} is a socket, device or nested repository, and a run's private copy of the project cannot contain it.`,
      next: 'Exclude it in the project settings (workspace excludes), or remove it from the project.'
    }
  }
  if (/dubious ownership/.test(raw)) {
    return {
      headline: "Couldn't start: Git refuses to read the project folder",
      detail: 'The folder belongs to a different user than the panel, and Git treats that as unsafe.',
      next: 'Fix the folder ownership, or mark it as safe for Git (git config --global --add safe.directory …).'
    }
  }
  if (/rev-parse HEAD|not a git repository|EMPTY_REPOSITORY|does not have any commits/i.test(raw)) {
    return {
      headline: "Couldn't start: the project is not a usable Git repository",
      detail: 'A run needs a project with at least one commit to start from.',
      next: 'Initialise the repository and make a first commit, then start again.'
    }
  }
  return null
}

export function failed (run) {
  const f = run.failure
  if (f) {
    const who = f.role ? ROLE(f.role) : 'an agent'
    const model = f.availability?.modelId ?? run.participants?.[f.role]?.model ?? null
    const said = firstLine(f.message)
    switch (f.class) {
      case 'auth':
        return { headline: `Stopped: ${who}'s AI tool is not signed in`, detail: `The login${model ? ` for ${model}` : ''} is missing or expired.`, cause: said || null, next: 'Sign that account in again, then start a new run.' }
      case 'quota':
        return { headline: `Stopped: ${model ?? 'a model'} reached its usage limit`,
          detail: f.availability?.exhaustedUntil ? `It is unavailable until ${f.availability.exhaustedUntil}; runs naming it are refused until then.` : null,
          cause: said || null,
          next: 'Wait for the limit to reset, or start a new run with a different model for that seat.' }
      case 'rate-limit':
      case 'transient':
        return { headline: 'Stopped: the AI provider kept refusing requests', detail: f.retries ? `Retried ${plural(f.retries, 'time')} first.` : null, cause: said || null, next: 'Start a new run later; the provider was busy or limiting requests.' }
      case 'output-limit':
        return { headline: `Stopped: ${who} ran out of output on the model's output token limit`, detail: f.retries ? `Retried ${plural(f.retries, 'time')} first.` : null, cause: said || null, next: run.integrity?.status === 'quarantined'
          ? "Its last attempt's source edits were not accepted. Inspect the retained workspace, then keep them, restore them, or abandon the run; a narrower task or a lower effort for that seat leaves more room for the answer."
          : 'Resume the run or start a new one; a narrower task or a lower effort for that seat leaves more room for the answer.' }
      case 'refusal':
        return { headline: `Stopped: the provider refused the content of ${who}'s turn`,
          detail: "It was not retried and the model stays available. What happens next is your decision: nothing rewrites the prompt or switches the seat's model on its own.",
          // Whole: the provider's words run past firstLine's limit, and they are the evidence.
          cause: f.message || null,
          next: resumeUnavailable(run)
            ? 'Resume is not available for this run; start a new run with a different model for that seat.'
            : 'Resume once to send the turn again, or start a new run with a different model for that seat.' }
      case 'environment':
        return { headline: `Stopped: ${who}'s AI tool could not run on this host`, cause: said || null, next: 'Fix the host problem named above, then start a new run.' }
      default:
        return { headline: `Stopped: ${who}'s AI tool crashed`, cause: said || null, next: 'Start a new run; if it happens again, try another model for that seat.' }
    }
  }
  if (run.blockedReason === 'preflight-refused') {
    // The first line of the refusal only says that it refused; the lines after
    // it name the tool and model that failed.
    const lines = String(run.preflight?.detail ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^refusing to launch/.test(l))
    if (run.preflight?.counts?.failures === 0 && run.preflight.counts.unproven > 0) {
      return { headline: "Couldn't start: a pre-start check got no answer", detail: 'Nothing failed and no agent was run; a probe timed out or was cancelled.', cause: lines.join('\n') || null, next: 'Start again; the same start is allowed.' }
    }
    return { headline: "Couldn't start: the AI tools failed their pre-start check", detail: 'No agent was run.', cause: lines.join('\n') || null, next: 'Fix what the check reported (a login, an install, a model name), then start again.' }
  }
  const launch = launchFailure(run.blockedReason)
  if (launch) return launch
  return { headline: 'Stopped with an error', detail: run.blockedReason ? null : 'No reason was recorded.', cause: firstLine(run.blockedReason, 600) || null, next: 'Start a new run once the cause is fixed.' }
}
