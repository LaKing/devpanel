import { issuesRoot, listProjectDirs, projectsRoot } from './project-path.mjs'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { promisify } from 'node:util'
import { readPart } from './issues/read.mjs'
import { listingPart } from './issues/listing.mjs'
import { runRecordsPart } from './issues/run-records.mjs'
import { createPart } from './issues/create.mjs'
import { stepsPart } from './issues/steps.mjs'
import { runHomesPart } from './issues/run-homes.mjs'
import { decisionsPart } from './issues/decisions.mjs'
import { lifecyclePart } from './issues/lifecycle.mjs'
import { notesPart } from './issues/notes.mjs'

// What this module shares with its parts (./issues/): its own functions from the start, its other names and each
// part's as the parts are installed below. A part reads all of it as `store.name`, so every copy of this module
// (tests import fresh ones) has parts of its own.
const store = { today, requireName, projectDirNames }

/*
 * File-backed issue storage, keyed by the project an issue was discovered in.
 *
 *   <ISSUES_DIR>/<project>/<YYYY-MM-DD>-<slug>/        the issue
 *   <ISSUES_DIR>/<project>/<YYYY-MM-DD>-<slug>/<NNN>-<slug>/   a step
 *
 * Directory names carry the identity — not issue.json — so everything sorts by
 * name alone and a folder made by hand still shows up.
 */

// Read once, at load: tests import a fresh copy after setting the variable.
// The projects root this process reads, fixed at load (the supervisor's is the same reading); the full verification takes it too.
export const PROJECTS_DIR = projectsRoot()

export const ISSUES_DIR = issuesRoot()

const META_FILE = 'issue.json'
const ISSUE_PATTERN = /^(\d{4}-\d{2}-\d{2})-(.+)$/
/** Whether a directory name is one the panel takes for an issue (getIssue's rule). */
export const isIssueId = (name) => typeof name === 'string' && ISSUE_PATTERN.test(name)
const STEP_PATTERN = /^(\d{3})-(.+)$/
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const STEP_NUMBER_WIDTH = 3

export class IssueError extends Error {
  constructor (message, status = 400) {
    super(message)
    this.status = status
  }
}

// --- naming ----------------------------------------------------------------

/** Lowercase, ASCII, hyphen-separated — and safe as a single path segment. */
export function slugify (input) {
  return String(input)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/** Local calendar date — an issue opened at 23:00 belongs to that day. */
export function today (date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function requireName (value, what, maxLength = 64) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new IssueError(`${what} needs a name`)
  if (name.length > maxLength) throw new IssueError('name is longer than 64 characters')

  const slug = slugify(name)
  if (!slug) throw new IssueError('name must contain at least one letter or digit')

  return { name, slug }
}

// --- projects --------------------------------------------------------------

async function projectDirNames () {
  return (await listProjectDirs(PROJECTS_DIR)).map(({ id }) => id)
}

/** The project ids alone, without counting their issues (the supervisor's poll lists each project's issues anyway). */
export const listProjectIds = () => projectDirNames()
const folderExists = (dir) => fs.stat(dir).then((s) => s.isDirectory(), () => false)

const git = promisify(execFile)

const endWithNewline = (text) => (text.endsWith('\n') ? text : text + '\n')

Object.assign(store, { PROJECTS_DIR, ISSUES_DIR, META_FILE, ISSUE_PATTERN, STEP_PATTERN, RUN_ID_PATTERN, IssueError, folderExists, git, endWithNewline })
Object.assign(store, readPart(store))
Object.assign(store, listingPart(store))
Object.assign(store, runRecordsPart(store))
Object.assign(store, createPart(store))
Object.assign(store, stepsPart(store))
Object.assign(store, runHomesPart(store))
Object.assign(store, decisionsPart(store))
Object.assign(store, lifecyclePart(store))
Object.assign(store, notesPart(store))
export const {
  listProjects, requireProject, listIssues, issueFamily, readRunRecord, readRunForWaits, readRunRecords, packedOperations, packedReceiptsFile,
  writeCoverageReceipt, fillPackedReceipt, createIssue, createInquiry, setInquiryClosure, listSteps, HOME_PATTERN, homeIdFor, CYCLE_HOME_PATTERN,
  cycleHomeIdFor, isRunHomeId, getRunHome, getRunHolder, listCycleHomes, ensureCycleHome, listRunHomes, ensureRunHome, getIssue, DISPOSITIONS,
  PRIORITIES, DEFAULT_PRIORITY, setIssueDisposition, setIssuePriority, createFollowUps, setIssueArchived, packArchived, deleteIssue,
  NOTE_FORMATS, noteFilename, classifyReference, createEngineNote, drainArchivedNotes, renderLinks, MAX_FILE_BYTES, safeFilename, addStepFile,
  readStepFile, createStep
} = store
