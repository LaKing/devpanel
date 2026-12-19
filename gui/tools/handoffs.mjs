#!/usr/bin/env node
/*
 * From triage to the first coding run, read-only (docs/top-level-supervisor.md "From triage to coding"): how long
 * each issue waited, divided among what it waited for, with time to start and the oldest eligible issue per project.
 *
 *   npm run --silent handoffs -- [--project <id>] [--from <utc>] [--to <utc>]
 *
 * The period selects by when the first coding run started; issues still waiting are listed whatever it is. Reads the
 * issue store, archived issues included, and issues/.handoffs/; writes nothing. Time nobody observed is `unknown`.
 */
import { ISSUES_DIR, listIssues, listProjects, readRunRecords } from '../server/issues.js'
import { CONFIG_ROOT, loadConfig } from '../server/config/load.mjs'
import { readAutoStart, readRefusal } from '../server/auto-start.mjs'
import { collectHandoffs, readHandoff } from '../server/handoffs.mjs'
import { codingPlaybooks, frozenWritesCode } from '../server/recommended-starts.mjs'

const USAGE = 'usage: npm run --silent handoffs -- [--project <id>] [--from <utc>] [--to <utc>]'
const opts = { project: null, from: null, to: null }
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  const name = args[i].replace(/^--/, '')
  if (args[i] === '--help') { console.error(USAGE); process.exit(0) }
  if (!(name in opts) || !args[i + 1] || args[i + 1].startsWith('--')) { console.error(`unknown or incomplete argument: ${args[i]}`); console.error(USAGE); process.exit(2) }
  opts[name] = args[++i]
}
for (const k of ['from', 'to']) {
  if (opts[k] == null) continue
  if (!Number.isFinite(Date.parse(opts[k]))) { console.error(`--${k} is not a date: ${opts[k]}`); process.exit(2) }
  opts[k] = Date.parse(opts[k])
}

const config = await loadConfig({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT })
const result = await collectHandoffs({ ...opts, listProjects, listIssues, readRunRecords, coding: codingPlaybooks(config), playbooks: new Set(config.playbooks.keys()),
  readWritesCode: (issue, run) => frozenWritesCode(issue.path, run.runId),
  readHandoff: (project, id) => readHandoff(ISSUES_DIR, project, id),
  readRefusal: async (issue, runId) => readRefusal(await readAutoStart(issue.path, runId)) })
console.log(JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2))
