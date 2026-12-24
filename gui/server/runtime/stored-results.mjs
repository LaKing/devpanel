/*
 * Stored selftest results (execution-contract.md "Stored selftest results"): a module's own
 * `testresults.json` in the live source, written by the framework's rules and read by them. The panel names the
 * modules, hands the drive the records that exist, keeps two runs from testing one content at once, writes a
 * delivered pass back and voids what failed. Which record is valid, what a content's identity is and which
 * module depends on which are the framework's answers; none of them is computed here.
 *
 * Kept in parts under stored-results/; every name exported from here still is.
 */
export { SET_SCHEMA, readAnswer } from './stored-results/format.mjs'
export { claimContents, claimKey, standingClaims } from './stored-results/claims.mjs'
export { beginTesting, endTesting, liveChecksum, liveModuleDir, sweepTesting, usableRecord, writeRecord, writeRecords } from './stored-results/content.mjs'
export { openStored, rejectScript, statedModules, storedMode, storedSupport, unusableAnswer } from './stored-results/drive.mjs'
