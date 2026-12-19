// Project infrastructure: what is wrong with a declared modules tier: its command templates, the targeted tier and
// the stage instance.
import { isSelftestReport } from '../runtime/baseline-failures.mjs'
import { CREATE_ID, DESTROY_ID, START_ID, SYNC_ID, namesInstance, takesChanged } from '../runtime/instance-drive.mjs'
import { confinedCommandErrors } from './confined.mjs'

// Words the shell would treat as anything but a plain word: no quote, expansion, operator, glob, comment or newline can be spelled in them.
const TEMPLATE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/

// The command is a path or a name, and with no `=` it cannot be an assignment that leaves the first name as the command.
// `@` is plain to the shell and begins every Boilerplate framework collection (`@boilerplate/tooling/<script>`).
const TEMPLATE_COMMAND = /^[A-Za-z0-9_.@/][A-Za-z0-9_.@/-]*$/

// Shell builtins and reserved words: some evaluate an argument (`eval`, `let`, `test -v 'a[$(x)]'`), and none runs a test suite.
const SHELL_WORDS = '. alias bg bind break builtin caller case cd command compgen complete compopt continue coproc declare dirs disown do done echo elif else enable esac eval exec exit export false fc fg fi for function getopts hash help history if in jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return select set shift shopt source suspend test then time times trap true type typeset ulimit umask unalias unset until wait while'.split(' ')

// Programs whose purpose is to run their arguments.
const RUNNERS = 'env nohup nice ionice setsid stdbuf timeout sudo doas su xargs chroot flock watch parallel sh bash dash ash zsh ksh fish busybox'.split(' ')

const NOT_A_TEST_COMMAND = new Set([...SHELL_WORDS, ...RUNNERS])

/**
 * Why a template is not `command word... {{tests}} word...`, or null. Validation
 * accepts only this form instead of reading shell syntax: single spaces between
 * plain words, a literally named command, and `{{tests}}` as a word of its own.
 * Nothing in it can change how the shell reads the generated quotes, so each name
 * reaches the command as one argument. A script takes anything more complex. What
 * a called program does with its arguments cannot be seen from here
 * (docs/project-infrastructure.md "The targeted tier").
 */
function templateProblem (run, placeholder = 'tests', { instance = false } = {}) {
  const slot = `{{${placeholder}}}`
  // The instance placeholders stand for a root and a name the engine builds from plain characters only.
  const plain = (word) => TEMPLATE_WORD.test(word) || (instance && ['{{instance}}', '{{instanceName}}'].includes(word))
  const count = run.split(slot).length - 1
  if (count !== 1) return `must hold ${slot} exactly once, found ${count}`
  const [command, ...words] = run.split(' ')
  if (!TEMPLATE_COMMAND.test(command)) return `must start with a literally named command, not ${JSON.stringify(command)}: anything more complex belongs in a script`
  if (NOT_A_TEST_COMMAND.has(command.slice(command.lastIndexOf('/') + 1))) return `must name a program that takes the tests as arguments; ${command} is a shell word or runs its arguments`
  for (const word of words) {
    if (word !== slot && !plain(word)) return `must be plain words separated by single spaces, with ${slot} as a word of its own, not ${JSON.stringify(word)}: anything more complex belongs in a script`
  }
  return null
}

/**
 * A targeted tier is a subset of the target that must run on its own and must
 * be able to prove what it ran: its template takes over one required command,
 * and what it needs or joins is in the tier, with a selftest report among it.
 */
export function targetedErrors (target, all) {
  const targeted = target.tiers.targeted
  if (!targeted) return []
  const errors = []
  const command = (target.commands ?? []).find(c => c.id === targeted.command)
  if (!command) errors.push(`tiers.targeted: ${targeted.command} is not a command of the target (a finalizer cannot take the template)`)
  else if (command.service === true) errors.push(`tiers.targeted: ${targeted.command} is a service and cannot take the template`)
  else if (command.required === false) errors.push(`tiers.targeted: ${targeted.command} is not required, so its failure would gate nothing`)
  for (const id of targeted.always) if (!all.some(c => c.id === id)) errors.push(`tiers.targeted: ${id} is not a command of the target`)
  const ids = [...targeted.always, targeted.command]
  const selected = all.filter(c => ids.includes(c.id))
  for (const c of selected) {
    for (const id of [...(c.needs ?? []), ...(c.join ? [c.join] : [])]) if (!ids.includes(id)) errors.push(`tiers.targeted: ${c.id} needs ${id}, which is not in the targeted tier`)
  }
  if (!selected.some(c => isSelftestReport(c.report))) errors.push('tiers.targeted: no command of the tier declares report: selftest, so nothing could prove the named tests ran')
  const problem = templateProblem(targeted.run)
  if (problem) errors.push(`tiers.targeted.run ${problem}`)
  return errors
}

/** The modules tier's slots in drive order (`modules-tier.mjs` expands test and browser per filter). */
export const MODULE_SLOTS = ['lint', 'load', 'restart', 'ready', 'test', 'browser']

/**
 * A modules tier (`modules`, docs/project-infrastructure.md "The modules tier"):
 * the templates take their placeholder once in the targeted tier's plain-word
 * form, so every file and filter reaches its program as one argument (test and
 * browser take `{{filter}}`, one command per filter, or `{{filters}}`, one
 * command with every filter as an argument of its own); every slot
 * is required and none is a service; and it carries no tiers or baseline, which
 * belong to the full verification.
 */
export function modulesErrors (target) {
  const modules = target?.modules
  if (!modules) return []
  const errors = []
  const slots = MODULE_SLOTS.filter((slot) => modules[slot]).map((slot) => ({ slot, ...modules[slot] }))
  const all = [...slots, ...(modules.finallyCommands ?? [])]
  if (new Set(all.map((c) => c.id)).size !== all.length) errors.push('modules: command ids must be unique')
  for (const c of slots) {
    if (c.required === false) errors.push(`modules.${c.slot}: every command of the modules tier is required`)
    if (c.service === true) errors.push(`modules.${c.slot}: a modules command cannot be a service (the stage instance is the project's own)`)
    if (c.needs || c.join) errors.push(`modules.${c.slot}: the modules tier runs in a fixed order; needs and join do not apply`)
  }
  for (const c of all) {
    const multi = ['test', 'browser'].includes(c.slot) && typeof c.run === 'string' && c.run.includes('{{filters}}')
    if (c.timeoutSecondsPerFilter !== undefined && !multi) errors.push(`${c.slot ? `modules.${c.slot}` : c.id}: timeoutSecondsPerFilter applies only to a test or browser template holding {{filters}}`)
  }
  for (const c of modules.finallyCommands ?? []) if (c.needs) errors.push(`${c.id}: finallyCommands always run and cannot declare needs`)
  // The selftest report is the tier's evidence: a drive that collects none could pass unexamined.
  if (!all.some((c) => isSelftestReport(c.report))) errors.push('modules: no command declares report: selftest (the test slot or a finalizer), so nothing would show which tests ran or failed')
  // Test and browser expand to `<id>-<n>`: no declared id may be one of those, or a log would overwrite another's.
  const expanding = ['test', 'browser'].filter((slot) => modules[slot]).map((slot) => modules[slot].id)
  if (modules.browser && modules.browser.id === modules.test.id) errors.push('modules: test and browser need different ids, they expand to the same <id>-<n>')
  for (const c of all) {
    for (const id of expanding) if (new RegExp(`^${id}-[0-9]+$`).test(c.id)) errors.push(`modules: ${c.id} is the id a generated ${id} command takes (${id}-<n>); rename one`)
  }
  const placeholder = { lint: 'files', test: 'filter', browser: 'filter' }
  for (const c of slots) {
    if (placeholder[c.slot]) {
      // test and browser take one filter per command, or every filter in one command ({{filters}}); never both.
      const multi = placeholder[c.slot] === 'filter' && typeof c.run === 'string' && c.run.includes('{{filters}}')
      const problem = templateProblem(c.run, multi ? 'filters' : placeholder[c.slot], { instance: Boolean(modules.instance) })
      if (problem) errors.push(`modules.${c.slot}.run ${problem}`)
    } else if (/\{\{(files|filters?|tests)\}\}/.test(c.run)) errors.push(`modules.${c.slot}.run: only lint takes {{files}} and only test and browser take {{filter}} or {{filters}}`)
  }
  if (modules.targeted) {
    if ((modules.timing ?? target.timing) !== 'approved') errors.push('modules.targeted requires timing: approved')
    for (const [slot, run] of Object.entries(modules.targeted)) {
      if (!modules[slot]) errors.push(`modules.targeted.${slot} needs a modules.${slot} command`)
      const problem = templateProblem(run, 'tests', { instance: Boolean(modules.instance) })
      if (problem) errors.push(`modules.targeted.${slot} ${problem}`)
      if (namesInstance(run) !== Boolean(modules.instance)) errors.push(`modules.targeted.${slot} must name the same kind of instance as the modules drive`)
    }
  }
  errors.push(...instanceErrors(modules, all))
  if (target.tiers) errors.push('modules and tiers do not go on one target: the modules tier is the per-revision check, tiers are the full verification')
  if (target.compareBaseline || target.baselineCache) errors.push('the modules tier has no base drive: compareBaseline and baselineCache do not apply')
  // One timing per tier: a playbook target may say it on the target or in modules, never two different ways.
  if (modules.timing && target.timing && modules.timing !== target.timing) errors.push(`modules.timing (${modules.timing}) and the target's timing (${target.timing}) disagree; declare the modules tier's timing once`)
  errors.push(...confinedCommandErrors({ commands: slots.map(({ slot, ...c }) => c), finallyCommands: modules.finallyCommands, confinement: target.confinement }).filter((e) => !e.startsWith('testDrive.confinement is set')))
  return errors
}

/**
 * A modules tier on a stage instance of its own (`modules.instance`, instance-drive.mjs):
 * create, start and destroy must name the instance they act on, the tier's own commands
 * name it too (one that named a fixed instance would test something else), and the tier is
 * unstructured, since creating an instance reads the candidate and manages units, which
 * neither command kind allows. Without `instance` no command may hold the placeholders.
 */
function instanceErrors (modules, all) {
  const instance = modules.instance
  if (!instance) return all.filter((c) => namesInstance(c.run)).map((c) => `${c.slot ? `modules.${c.slot}` : c.id}: {{instance}} and {{instanceName}} need modules.instance; without it the tier runs on the one fixed instance its commands name`)
  const errors = []
  if (instance.root.split('/').includes('..')) errors.push('modules.instance.root must not hold parent traversal')
  for (const step of ['create', 'start', 'destroy']) if (!namesInstance(instance[step].run)) errors.push(`modules.instance.${step}.run must name the instance: {{instanceName}} or {{instance}}`)
  if (instance.gc && namesInstance(instance.gc.run)) errors.push('modules.instance.gc.run removes what no run holds on the stage host; it names no instance')
  const sync = instance.syncDependencies
  if (sync) {
    if (!namesInstance(sync.run) || !takesChanged(sync.run)) errors.push('modules.instance.syncDependencies.run must name the owner ({{instanceName}}) and hold {{changed}} exactly once, as a word of its own: the revision\'s changed manifest paths')
    if (!namesInstance(sync.revert.run)) errors.push('modules.instance.syncDependencies.revert.run must name the owner: {{instanceName}}')
    if (!instance.create.unavailableExitCodes?.length) errors.push('modules.instance.syncDependencies needs create.unavailableExitCodes: the sync runs when create answers one of them')
    if (sync.busyExitCodes?.some((code) => sync.unavailableExitCodes?.includes(code))) errors.push('modules.instance.syncDependencies: an exit status is either a wait (busyExitCodes) or a refusal (unavailableExitCodes), not both')
  }
  if (instance.start.staleExitCodes?.some((code) => instance.start.busyExitCodes?.includes(code))) errors.push('modules.instance.start: an exit status is either a wait (busyExitCodes) or a stale instance (staleExitCodes), not both')
  for (const c of all) if ([CREATE_ID, START_ID, SYNC_ID, DESTROY_ID].includes(c.id)) errors.push(`modules: ${c.id} is the id of the engine's own instance command; rename it`)
  for (const slot of ['load', 'restart', 'ready', 'test']) if (!namesInstance(modules[slot].run)) errors.push(`modules.${slot}.run must name the instance ({{instance}} or {{instanceName}}): with modules.instance every drive runs on the run's own instance`)
  if (all.some((c) => c.kind)) errors.push('modules.instance needs an unstructured tier (no command kinds): creating an instance reads the candidate and manages units')
  // The full verification on an instance (full-verification-drive.mjs instanceCycleTarget): each command
  // names the cycle's instance, so none of them can act on the base instance or another run's.
  const suite = instance.fullSuite
  if (suite) {
    if (suite.parallelSelftest && (!/^@boilerplate\/tooling\/stage-module-selftest\.sh \{\{instance\}\} [A-Za-z0-9._-]+ --all$/.test(suite.test.run) ||
      !isSelftestReport(suite.test.report) || suite.browser?.report ||
      [...(modules.finallyCommands ?? []), ...(suite.finallyCommands ?? [])].some(c => c.report))) {
      errors.push('modules.instance.fullSuite.parallelSelftest requires stage-module-selftest.sh {{instance}} <starter> --all and a selftest report only on test')
    }
    if (suite.parallelBrowser && (!suite.browser || !isSelftestReport(suite.test.report) || suite.browser.report ||
      [...(modules.finallyCommands ?? []), ...(suite.finallyCommands ?? [])].some(c => c.report))) {
      errors.push('modules.instance.fullSuite.parallelBrowser requires a browser command and a selftest report directly on test, with no report on browser or collectors')
    }
    const own = [...[['test', suite.test], ['browser', suite.browser]].filter(([, c]) => c).map(([slot, c]) => ({ slot, ...c })), ...(suite.finallyCommands ?? [])]
    for (const c of own) {
      const label = c.slot ? `modules.instance.fullSuite.${c.slot}` : `modules.instance.fullSuite.finallyCommands ${c.id}`
      if (!namesInstance(c.run)) errors.push(`${label}.run must name the instance ({{instance}} or {{instanceName}}): the full verification never runs on a fixed instance`)
      if (/\{\{(files|filters?|tests)\}\}/.test(c.run)) errors.push(`${label}.run runs the whole suite: {{files}}, {{filter}} and {{filters}} do not apply`)
      if (c.kind) errors.push(`${label}: modules.instance needs an unstructured tier (no command kinds)`)
      if (c.slot && c.required === false) errors.push(`${label}: the whole suite and the browser run are required`)
    }
    for (const c of all) if (!c.slot && !namesInstance(c.run)) errors.push(`modules.finallyCommands ${c.id}: the full verification runs it on the cycle's instance, so it must name the instance ({{instance}} or {{instanceName}})`)
    const ids = [...all, ...own].map((c) => c.id)
    if (new Set(ids).size !== ids.length) errors.push('modules.instance.fullSuite: command ids must be unique beside the tier\'s own')
    if (![...all.filter((c) => !c.slot), ...own].some((c) => isSelftestReport(c.report))) errors.push('modules.instance.fullSuite: neither fullSuite.test nor a finalizer declares report: selftest, so nothing would show which tests ran')
    // The rerun of failed tests alone (full-verification-rerun.mjs): its own template selects named tests on the cycle's instance.
    const rerun = suite.rerun?.test
    if (rerun) {
      const label = 'modules.instance.fullSuite.rerun.test'
      if (!namesInstance(rerun.run)) errors.push(`${label}.run must name the instance ({{instance}} or {{instanceName}}): the rerun runs on the cycle's instance`)
      if (/\{\{(files|filters?)\}\}/.test(rerun.run)) errors.push(`${label}.run selects named tests: {{test}} or {{tests}}, not {{files}}, {{filter}} or {{filters}}`)
      else {
        const problem = templateProblem(rerun.run, rerun.run.includes('{{tests}}') ? 'tests' : 'test', { instance: true })
        if (problem) errors.push(`${label}.run ${problem}`)
      }
      if (rerun.kind) errors.push(`${label}: modules.instance needs an unstructured tier (no command kinds)`)
      if (rerun.required === false) errors.push(`${label}: the rerun decides the entry, so it is required`)
      if ([...all, ...own].some((c) => c.id === rerun.id)) errors.push(`${label}: its id must be unique beside the tier's and the suite's own`)
      // The rerun drive is that command and the collectors (the tier's and the suite's): one of them must show which tests passed.
      const collectors = [...(modules.finallyCommands ?? []), ...(suite.finallyCommands ?? [])]
      if (!isSelftestReport(rerun.report) && !collectors.some((c) => isSelftestReport(c.report))) errors.push(`${label}: neither it nor a collector declares report: selftest, so nothing would show whether a rerun test passed`)
    }
  }
  return errors
}
