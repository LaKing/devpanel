/*
 * Durable run state, under <issue>/runs/<run-id>/.
 *
 *   run.json                 status, participants, sessions, step map, approvals
 *   resolved-playbook.json   the snapshot this run executes — prompt BYTES, not paths
 *   outputs/NNN.json         structured agent output, kept out of the step folder
 *   artifacts/               patches and delivery artifacts
 *   events.jsonl             append-only transitions
 *
 * State is written before any event is emitted, so a reconnecting client
 * reconstructs progress from storage and never from the stream.
 *
 * Kept in parts under store/; every name exported from here still is.
 */
export { runsDir, runDir } from './store/paths.mjs'
export { buildSnapshot, initRun, pauseIdOf, readRun, journalOverlay, readRunReadOnly, readJournalFinding, readSnapshot, writeRun, writePrompt, readPrompts, writeOutput, readOutputs, writeBaseline, readBaseline, newRunId } from './store/run-files.mjs'
export { appendEvent, inspectRunJournal, readEvents, inspectJournalReadOnly, requireCompleteEvents, __journalCache } from './store/journal.mjs'
export { liveFile, appendLive, appendLiveFile, readLive, readLiveFile, LIVE_PAGE_BYTES, LIVE_PAGE_ENTRIES, clipForDelivery, pageLive, sliceLiveEntry, parseLiveQuery, readLiveView } from './store/live.mjs'
