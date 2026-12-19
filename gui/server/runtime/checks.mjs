/*
 * The check runner.
 *
 * A check is evidence about ONE revision: the candidate is rebuilt from its
 * base commit and patch into an isolated directory, that directory is
 * fingerprinted and must equal the revision, and only then do the target's
 * commands run in it. Every command's exit status, duration and log are kept
 * under runs/<run-id>/checks/<n>/ so a result can be re-read, not re-trusted.
 *
 * Results follow the contract's vocabulary and never rewrite the requirement:
 *   passed       every required command exited 0
 *   failed       a required command did not
 *   unavailable  the candidate could not be materialised or reached, a command
 *                declaring reportsUnavailable said what it could not obtain,
 *                or the run was cancelled — nothing was proven either way
 *   not-run      there is no target (recorded by the engine, not here)
 *
 * Transport for `ssh` is an archive of the verified reconstruction whose
 * SHA-256 is recomputed on arrival; a mismatch means the result is not bound
 * to the revision and is `unavailable`.
 *
 * Kept in parts under checks/; every name exported from here still is.
 */
export { runChecks } from './checks/run-checks.mjs'
export { withStageInstance, discardInstance } from './checks/stage-instance.mjs'
export { runOne, resultLines } from './checks/commands.mjs'
export { parseRemoteListing } from './checks/ssh.mjs'
export { compareCandidate, compareWithBaseline } from './checks/compare.mjs'
