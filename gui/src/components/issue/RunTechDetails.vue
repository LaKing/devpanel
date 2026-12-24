<script setup>
import { inject } from 'vue'
import ModulesCheck from './ModulesCheck.vue'
import { formatBytes, formatHms, formatMTokens, formatMillis } from '@/format'

const { issue, run, shown, elapsed, budgets, BUDGET_NAME, preflight, timing, metrics, short } = inject('issuePage')
</script>

<template>
  <details v-show="shown('tech')" class="tech">
    <summary>Technical details</summary>

    <div class="tech__body">

      <p class="kv"><span>Folder</span><code>{{ issue.path }}</code></p>

      <template v-if="run">
        <p class="kv"><span>Playbook</span>{{ run.playbook.id }} <span class="muted">({{ run.playbook.strategy }} v{{ run.playbook.strategyVersion }})</span></p>
        <p class="kv"><span>Status</span>{{ run.status }}<template v-if="run.blockedReason"> · <code>{{ run.blockedReason }}</code></template></p>
        <p v-for="stop in run.stopRequests" :key="stop.at" class="kv"><span>Stop requested</span>{{ stop.actor }} · {{ stop.origin }} · {{ stop.at }}</p>
        <template v-for="entry in run.resumeHistory" :key="entry.at">
          <details v-if="entry.strategy">
            <summary>Round {{ entry.strategy.targetRound + 1 }} · {{ entry.strategy.phase }} · {{ entry.actor }} · {{ entry.at }}</summary>
            <p class="kv"><span>Change</span>{{ entry.strategy.change }}</p>
            <p class="kv"><span>Test</span>{{ entry.strategy.test }}</p>
          </details>
        </template>
        <p v-if="run.result" class="kv"><span>Result</span>{{ run.resultLabel ?? run.result }}</p>
        <p class="kv"><span>Phase</span>{{ run.phase?.id ?? '—' }}<template v-if="run.phase && run.phase.round > 0"> · round {{ run.phase.round + 1 }}</template></p>
        <p v-if="timing" class="kv"><span>Agent time</span>{{ formatHms(timing.agentMs) }} in agents, of {{ elapsed }} total</p>
        <p v-if="metrics" class="kv"><span>Rounds</span>{{ metrics.roundsText }}</p>
        <p v-if="metrics" class="kv"><span>Time split</span>{{ metrics.timeText }}</p>
        <p v-if="metrics?.findingsText" class="kv"><span>Findings</span>{{ metrics.findingsText }}</p>
        <p v-if="metrics?.regressionsText" class="kv"><span>Regressions</span>{{ metrics.regressionsText }}</p>
        <p v-if="run.landed" class="kv"><span>Landed by hand</span>{{ run.landed.by }} · {{ run.landed.commit ? `commit ${run.landed.commit}` : run.landed.checkout }} · {{ run.landed.landedAt }} · {{ run.landed.applied }} · beyond the patch: {{ run.landed.handChanges }}</p>
        <p v-if="timing && (timing.abandonedMs > 0 || timing.unknownSteps > 0)" class="kv"><span>Unaccounted</span>{{ formatMillis(timing.abandonedMs) }} abandoned turns<template v-if="timing.unknownSteps"> · {{ timing.unknownSteps }} step(s) unmeasured</template></p>
        <p v-if="preflight" class="kv"><span>Preflight</span>{{ preflight.state }} · {{ preflight.attempts }} probe{{ preflight.attempts === 1 ? '' : 's' }}<template v-if="preflight.usage?.tokens"> · {{ formatMTokens(preflight.usage.tokens) }}</template></p>
        <pre v-if="preflight?.detail" class="mono-block">{{ preflight.detail }}</pre>

        <h3 class="block__sub">Budgets</h3>
        <div class="budgets">
          <div v-for="b in budgets.filter((x) => x.key !== 'maxCostUsd')" :key="b.key" class="budget">
            <span class="budget__name">{{ BUDGET_NAME[b.key] ?? b.key }}</span>
            <v-progress-linear :model-value="Math.min(100, (b.used / b.cap) * 100)" height="4" rounded
                               :color="b.used / b.cap > 0.9 ? 'error' : b.used / b.cap > 0.75 ? 'warning' : 'primary'" />
            <span class="budget__figure">{{ b.used }} / {{ b.cap }}{{ b.unit }}</span>
          </div>
        </div>

        <template v-if="run.failure">
          <h3 class="block__sub">Runtime failure</h3>
          <p class="kv"><span>Class</span>{{ run.failure.class }} in {{ run.failure.role }} · {{ run.failure.stepId }}<template v-if="run.failure.retries"> · retried {{ run.failure.retries }}×</template></p>
          <pre class="mono-block">{{ run.failure.message }}</pre>
        </template>
        <template v-if="run.integrity?.status === 'quarantined'">
          <h3 class="block__sub">Integrity quarantine</h3>
          <p class="muted">{{ run.integrity.latest?.reason }} · <template v-if="run.integrity.latest?.attribution === 'concurrent-observation'">observed by </template>{{ run.integrity.latest?.role }} · turn {{ run.integrity.latest?.invocationId }}</p>
          <p v-if="run.integrity.latest?.concurrentRoles" class="muted">The workspace was shared by {{ run.integrity.latest.concurrentRoles.join(', ') }}. The source of the change is unknown.</p>
          <pre class="mono-block">{{ (run.integrity.latest?.changes?.paths ?? []).map((e) => `${e.change}: ${e.path}`).join('\n') }}</pre>
        </template>
        <p v-if="run.journal?.recoveryRequired" class="error-text">{{ run.journal.message }} Only the readable event prefix is shown; the original journal and workspace are retained.</p>
        <p v-if="run.recovery?.reason" class="kv"><span>Recovery</span>{{ run.recovery.reason }}</p>

        <h3 class="block__sub">Workspace</h3>
        <p class="kv"><span>Path</span><code>{{ run.workspace?.path ?? '—' }}</code> <span class="muted">{{ run.workspace?.state }}</span></p>
        <p v-for="tree in run.workspace?.base?.headTrees" :key="tree.path" class="kv"><span>Read-only at HEAD</span>{{ tree.path }} · {{ short(tree.tree) }}</p>
        <p v-if="run.workspace?.base" class="kv"><span>Base</span>{{ run.workspace.base.policy }} · {{ short(run.workspace.baseCommit) }}<template v-if="run.workspace.base.dirtyPaths"> · {{ run.workspace.base.dirtyPaths }} modified path(s)</template></p>
        <p v-if="run.currentWindow" class="kv"><span>Evidence window</span>{{ run.currentWindow.capturedAt }} · {{ run.currentWindow.coverage }}</p>

        <h3 class="block__sub">Candidate</h3>
        <p v-if="!run.currentRevision" class="muted">No code candidate was produced.</p>
        <p v-else class="kv"><span>Revision</span><code class="wrap">{{ run.currentRevision }}</code> <span class="muted">({{ run.revisions.length }} recorded)</span></p>
        <template v-if="run.revisions.at(-1)?.modules">
          <p class="kv"><span>Changed modules</span><template v-if="run.revisions.at(-1).modules.changed.length"><code v-for="m in run.revisions.at(-1).modules.changed" :key="m" class="mr-2">{{ m }}</code></template><span v-else class="muted">none</span></p>
          <p v-if="run.revisions.at(-1).affectedModules?.unlisted?.length" class="kv"><span>Not in the triage list</span><code v-for="m in run.revisions.at(-1).affectedModules.unlisted" :key="m" class="mr-2">{{ m }}</code></p>
          <p v-if="run.revisions.at(-1).affectedModules?.core" class="kv"><span>Core directories</span><code v-for="d in run.revisions.at(-1).affectedModules.core.dirs" :key="d" class="mr-2">{{ d }}</code></p>
        </template>

        <h3 class="block__sub">Approvals</h3>
        <p v-if="!run.approvals.length" class="muted">None.</p>
        <p v-for="a in run.approvals" :key="a.step" class="kv"><span>{{ a.role }}</span>step {{ a.step }} · {{ a.appliesToCurrentRevision ? 'applies' : 'superseded' }} · <code>{{ short(a.revision) }}</code></p>

        <h3 class="block__sub">Checks</h3>
        <p v-if="run.contentWait" class="kv" data-test="content-wait"><span>Waiting</span>since {{ run.contentWait.since }} for {{ run.contentWait.holders.map((h) => `run ${h.runId} (${h.kind === 'extra' ? 'the other modules of its tree' : `${h.kind} drive`})`).join(', ') }}, which tests the same module content</p>
        <p class="muted">requirement {{ run.checks?.requirement ?? '—' }} · target {{ run.checks?.target?.kind ?? 'none' }}</p>
        <div v-for="c in run.checkResults" :key="`${c.revision}:${c.at}`" class="check">
          <p class="kv"><span>{{ c.result }}</span><code>{{ short(c.revision) }}</code> · {{ c.target ?? 'no target' }}<template v-if="c.tier"> · {{ c.tier }} tier</template><template v-if="c.materialization"> · candidate {{ c.materialization.verified ? 'verified' : 'NOT verified' }}</template><template v-if="c.carriedFrom"> · carried from <code>{{ short(c.carriedFrom) }}</code>, no drive</template><template v-if="c.continuedFrom"> · continued the smoke's instance</template><template v-else-if="c.continuation"> · from scratch ({{ c.continuation.reason }})</template><template v-if="!c.appliesToCurrentRevision"> · superseded</template></p>
          <p v-if="c.error" class="muted">{{ c.error }}</p>
          <template v-if="c.resources">
            <p v-if="c.resources.host?.minAvailableKiB != null" class="kv"><span>Host</span>
              {{ formatBytes(c.resources.host.minAvailableKiB * 1024) }} min available
              <template v-if="c.resources.host.maxSwapKiB != null"> · {{ formatBytes(c.resources.host.maxSwapKiB * 1024) }} max swap</template>
              <template v-if="c.resources.host.peakInPagesPerSec != null"> · {{ c.resources.host.peakInPagesPerSec }} peak swap-in pages/s</template>
              <template v-if="c.resources.host.maxSomeAvg10 != null"> · {{ c.resources.host.maxSomeAvg10 }}% peak memory PSI (some, 10s)</template>
            </p>
            <p v-if="c.resources.instance?.MemoryPeak != null" class="kv"><span>Instance since start</span>
              {{ formatBytes(c.resources.instance.MemoryPeak) }} peak memory
              <template v-if="c.resources.instance.MemorySwapPeak != null"> · {{ formatBytes(c.resources.instance.MemorySwapPeak) }} peak swap</template>
            </p>
            <p v-if="c.resources.panelGC" class="kv"><span>Panel GC</span>{{ c.resources.panelGC.count }} events · {{ c.resources.panelGC.longestMs }} ms longest</p>
            <p v-if="c.resources.gcProfileMaxMs != null" class="kv"><span>Test profile</span>Up to {{ c.resources.gcProfileMaxMs }} ms attributed to GC in one CPU profile</p>
          </template>
          <p v-for="m in c.modules?.tests ?? []" :key="m.id" class="kv kv--indent"><code>{{ m.id }}</code> {{ m.slot }} of <code>{{ m.names?.join(', ') ?? m.filters?.join(', ') ?? m.module ?? `core ${m.core}` }}</code></p>
          <ModulesCheck :check="c" />
          <p v-for="cmd in c.commands ?? []" :key="cmd.id" class="kv kv--indent">
            <v-icon :icon="cmd.passed ? '$checkCircle' : '$alertCircle'" size="14" :color="cmd.passed ? 'success' : cmd.required ? 'error' : 'warning'" />
            <code>{{ cmd.id }}</code> exit {{ cmd.exitCode ?? cmd.signal ?? '—' }}{{ cmd.timedOut ? ' (timed out)' : '' }}{{ cmd.required === false ? ' · optional' : '' }}<template v-if="cmd.durationMs != null"> · {{ Math.round(cmd.durationMs / 1000) }}s</template> · <code>{{ c.dir }}/{{ cmd.log }}</code>
          </p>
        </div>

        <template v-if="run.diagnosticDrives?.length">
          <h3 class="block__sub">Diagnostic drives</h3>
          <p class="muted">Variants of a revision, driven for evidence: not checks, not reviewed, not delivered.</p>
          <div v-for="d in run.diagnosticDrives" :key="d.n" class="check">
            <p class="kv"><span>{{ d.result ?? d.status }}</span>of <code>{{ short(d.ofRevision) }}</code> · {{ d.target ?? 'no drive' }} · {{ d.reason }}</p>
            <p v-if="d.error" class="muted">{{ d.error }}</p>
            <p v-for="cmd in d.commands ?? []" :key="cmd.id" class="kv kv--indent">
              <v-icon :icon="cmd.passed ? '$checkCircle' : '$alertCircle'" size="14" :color="cmd.passed ? 'success' : 'warning'" />
              <code>{{ cmd.id }}</code> exit {{ cmd.exitCode ?? cmd.signal ?? '—' }} · <code>{{ d.dir }}/{{ cmd.log }}</code>
            </p>
          </div>
        </template>

        <h3 class="block__sub">Outstanding findings</h3>
        <p v-if="!run.outstandingFindings.length" class="muted">None.</p>
        <p v-for="f in run.outstandingFindings" :key="f.id" class="kv"><span>{{ f.severity }}</span>{{ f.description }}</p>

        <h3 class="block__sub">Delivery</h3>
        <p v-if="!run.delivery" class="muted">Nothing delivered.</p>
        <template v-else>
          <p class="kv"><span>{{ run.delivery.action }}</span>{{ run.delivery.completedAt ? 'completed' : 'not completed' }}<template v-if="run.delivery.artifactRef"> · <code>{{ run.delivery.artifactRef }}</code></template><template v-if="run.delivery.bytes != null"> · {{ formatBytes(run.delivery.bytes) }}</template></p>
          <p v-if="run.delivery.reconstruction" class="muted">{{ run.delivery.reconstruction.verified ? 'Reconstruction verified against the approved fingerprint.' : (run.delivery.reconstruction.detail || 'Reconstruction did not match.') }}</p>
          <p v-if="run.delivery.error" class="muted">{{ run.delivery.error }}</p>
        </template>

        <h3 class="block__sub">Closure</h3>
        <p v-if="!run.closure" class="muted">Not evaluated.</p>
        <template v-else>
          <p v-if="run.closure.acceptedCheckRisk" class="kv"><span>Accepted check failures</span>{{ run.closure.acceptedCheckRisk.by }} · {{ run.closure.acceptedCheckRisk.failures.map((f) => f.key).join(', ') }} · {{ run.closure.acceptedCheckRisk.reason }}</p>
          <p class="kv"><span>Verification</span>{{ run.closure.verificationLevel }} · authority {{ run.autoClose?.minimumVerification ?? '—' }}<template v-if="run.closure.independentAudit === false"> · no independent reviewer</template></p>
          <p v-for="(met, name) in run.closure.conditions" :key="name" class="kv kv--indent">
            <v-icon :icon="met ? '$checkCircle' : '$alertCircle'" size="14" :color="met ? 'success' : undefined" />
            <code>{{ name }}</code>
          </p>
        </template>
      </template>
    </div>
  </details>
</template>

<style scoped>
.block__sub { font-size: 0.8125rem; font-weight: 600; margin: 12px 0 4px; }
/* ---- technical details */
.tech { border-top: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 10%, transparent); padding-top: 10px; }
.tech > summary, .more > summary { cursor: pointer; font-size: 0.8125rem; font-weight: 550; opacity: 0.75; }
.tech__body { margin-top: 10px; display: flex; flex-direction: column; gap: 2px; }
.kv { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-size: 0.75rem; line-height: 1.5; overflow-wrap: anywhere; }
.kv > span:first-child { min-width: 6.5rem; opacity: 0.55; }
.kv--indent { padding-left: 12px; align-items: center; }
.kv code, .wrap { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; overflow-wrap: anywhere; }
.check { margin-bottom: 4px; }
.budgets { display: grid; gap: 6px; }
.budget { display: grid; grid-template-columns: 4.5rem 1fr auto; align-items: center; gap: 8px; }
.budget__name { font-size: 0.75rem; opacity: 0.6; }
.budget__figure { font-size: 0.75rem; font-variant-numeric: tabular-nums; opacity: 0.6; }
.mono-block {
  margin: 4px 0; padding: 8px 10px; border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere;
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 5%, transparent);
}
.muted { font-size: 0.8125rem; opacity: 0.6; }
.error-text { color: rgb(var(--v-theme-error)); font-size: 0.8125rem; margin-top: 6px; }
</style>
