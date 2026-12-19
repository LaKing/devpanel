import { api } from '@/api'
import { createSeq } from '@/freshness'
import { startAdmitted } from '@/action-offers'

export function useStartRunLaunch (dialog) {
  const { props, emit, freshness, startShownAt, open, chosen, previewData, starting, error, hold, overrideReason, startable } = dialog
  const pregateSeq = createSeq()

  /** Whether the hold shown is still the one a start would meet now (pregate.current). */
  function holdStillApplies (fresh, shown) {
    const current = fresh?.current
    if (current?.holds === true && current.key === shown?.key) return true
    hold.value = null
    if (current?.configured === false || current?.holds === false) return 'The pre-gate no longer holds this issue; start Triage normally. Nothing was sent.'
    return 'The issue changed since the pre-gate decided; start again to see its decision now. Nothing was sent.'
  }

  async function start (override = false) {
    if (!startable.value) return
    if (override && !overrideReason.value.trim()) return
    starting.value = true
    error.value = ''
    const shownHold = override ? hold.value : null
    // Everything the start sends is fixed at this click, from the preview the operator read:
    // a setting changed (and previewed again) while it is being revalidated changes nothing sent.
    // The hash binds the start to that configuration: if the playbook changed on disk in between,
    // the server refuses rather than running something the operator never saw. Start anyway names
    // the hold it overrides; the server refuses when another one (or none) applies by then.
    const payload = {
      playbook: chosen.value,
      configHash: previewData.value.configHash,
      configInputs: previewData.value.configInputs,
      modulesScope: previewData.value.modulesCoverage?.scope ?? null,
      // A plain copy: a reactive proxy cannot be cloned, and a later edit must not reach it.
      runOptions: JSON.parse(JSON.stringify(previewData.value.runOptions ?? {})),
      pregate: override ? { override: true, reason: overrideReason.value.trim(), expectKey: shownHold?.key ?? null } : null
    }
    const payloadPreview = previewData.value
    const send = (t) => api.startRun(t.project, t.issueId, payload.playbook, payload.configHash, payload.runOptions, payload.pregate, payload.configInputs, payload.modulesScope)
    try {
      let run
      if (freshness) {
        const r = await freshness.guard({
          label: override ? 'Start anyway' : 'Start run',
          runId: null,
          before: startShownAt(),
          identity: freshness.startIdentity,
          offered: () => freshness.startable() && startAdmitted(freshness.issue(), payloadPreview),
          // Start anyway re-reads the hold the server's own check would apply now.
          ...(override ? { source: () => freshness.ownRead(pregateSeq, `${props.project}/${props.issueId}`, () => api.pregate(props.project, props.issueId)), verify: (fresh) => holdStillApplies(fresh, shownHold) } : {})
        }, send)
        if (!r.sent) { error.value = r.notice; return }
        run = r.value
      } else run = await send({ project: props.project, issueId: props.issueId })
      hold.value = null
      overrideReason.value = ''
      open.value = false
      emit('started', run)
    } catch (e) {
      if (e.body?.code === 'PREGATE_HOLD') hold.value = { message: e.message, ...e.body.pregate }
      else if (e.body?.code === 'PREGATE_CHANGED') { hold.value = e.body.pregate ? { message: e.message, ...e.body.pregate } : null; error.value = `${e.message}. Nothing was started.` }
      else error.value = e.message
    } finally {
      starting.value = false
    }
  }

  return { holdStillApplies, start }
}
