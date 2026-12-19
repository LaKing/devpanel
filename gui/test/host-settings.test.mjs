import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { hostSettings, pendingCarry, DEFAULT_DIGEST_FILES, DEFAULT_FORBIDDEN_PREFIXES } from '../server/config/host-settings.mjs'
import { HOST_CONFIG_ENV } from '../server/config/host-config.mjs'
import { forbiddenRoots } from '../server/runtime/selection.mjs'
import { withConfinementDefaults, managedRemoteCommand, controlDir } from '../server/runtime/remote-check-process.mjs'

export const name = 'host settings — an installation\'s own defaults, neutral without them, never a silent fallback'

const write = async (file, text) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text) }

export default async function (t) {
  const temps = []
  const temp = async (p) => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p))); temps.push(d); return d }
  try {
    t.section('1. without a file: the neutral defaults, naming no installation')
    {
      const root = await temp('devpanel-settings-root-')
      const s = hostSettings({ root, hostDir: path.join(root, 'host-config'), env: {} })
      t.eq('a shutdown\'s runs are resumed unless switched off', s.resumeAfterShutdown, true)
      t.eq('defaults', [s.file, s.pending, s.projectsRoot, s.proxyLogin, s.projectActions.headerMarkers, s.testDrive.confinement, s.selection.forbiddenPrefixes, s.skill.linkBaseVariable, s.reporter.panelUrl, s.seatGuidance.projects],
        [null, false, path.dirname(root), { usersDir: null, digestFiles: DEFAULT_DIGEST_FILES }, ['DEVPANEL'], { user: null, home: null }, DEFAULT_FORBIDDEN_PREFIXES, null, null, []])
    }

    t.section('2. a file: its values, defaults for what it leaves out')
    {
      const hostDir = await temp('devpanel-settings-host-')
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({
        projectsRoot: '/opt/projects',
        proxyLogin: { usersDir: '/var/lib/proxy/{hostname}/users', digestFiles: ['.proxy.hash', '.hash'] },
        projectActions: { headerMarkers: ['EDITOR', 'DEVPANEL'] },
        testDrive: { confinement: { user: 'app', home: '/var/app' } },
        selection: { forbiddenPrefixes: ['production', 'stage'] }
      }))
      const s = hostSettings({ hostDir })
      t.eq('read as written, {hostname} replaced, DEVPANEL first and once', [s.file, s.projectsRoot, s.proxyLogin.usersDir, s.proxyLogin.digestFiles, s.projectActions.headerMarkers, s.testDrive.confinement, s.selection.forbiddenPrefixes, s.seatGuidance.projects],
        [path.join(hostDir, 'settings.json'), '/opt/projects', `/var/lib/proxy/${os.hostname()}/users`, ['.proxy.hash', '.hash'], ['DEVPANEL', 'EDITOR'], { user: 'app', home: '/var/app' }, ['production', 'stage'], []])
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ projectsRoot: '/opt/other' }))
      t.eq('an edit is seen without a restart', hostSettings({ hostDir }).projectsRoot, '/opt/other')
      // A different length than the file before it: an edit is recognised by the file's time and size, and two writes can share a clock tick.
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ resumeAfterShutdown: false, projectsRoot: '/opt/projects' }))
      t.eq('the automatic resume can be switched off', hostSettings({ hostDir }).resumeAfterShutdown, false)

      // The top-level supervisor's review-rounds wake (docs/top-level-supervisor.md "When a review loop does not converge").
      t.eq('the review-rounds wake fires at the third non-approving round by default', hostSettings({ hostDir }).supervisor.reviewRoundWakes, [3])
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ supervisor: { reviewRoundWakes: [9, 3, 6] }, projectsRoot: '/opt/projects/x' }))
      t.eq('further thresholds are read, ascending', hostSettings({ hostDir }).supervisor.reviewRoundWakes, [3, 6, 9])
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ supervisor: { reviewRoundWakes: [] }, projectsRoot: '/opt/projects/xy' }))
      t.eq('and an empty list switches it off', hostSettings({ hostDir }).supervisor.reviewRoundWakes, [])
      for (const [label, wakes] of [['zero', [0]], ['a duplicate', [3, 3]], ['a fraction', [2.5]], ['a string', ['3']]]) {
        const bad = await temp('devpanel-settings-wakes-')
        await write(path.join(bad, 'settings.json'), JSON.stringify({ supervisor: { reviewRoundWakes: wakes } }))
        let refused = null
        try { hostSettings({ hostDir: bad }) } catch (e) { refused = e.message }
        t.ok(`a threshold list with ${label} is refused`, /reviewRoundWakes/.test(refused ?? ''), refused)
      }
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ resumeAfterShutdown: false, projectsRoot: '/opt/projects' }))

      const projects = await temp('devpanel-settings-projects-')
      for (const name of ['production.app.example', 'stage.app.example', 'staging.app.example', 'app-project']) await fs.mkdir(path.join(projects, name))
      const roots = await forbiddenRoots({ projectsDir: projects, prefixes: ['production', 'stage'], mountinfo: '/nonexistent' })
      t.eq('the configured prefixes decide which projects-root entries are container filesystems', ['production.app.example', 'stage.app.example', 'staging.app.example', 'app-project'].map((n) => roots.has(path.join(projects, n))), [true, true, false, false])
      const neutral = await forbiddenRoots({ projectsDir: projects, mountinfo: '/nonexistent' })
      t.eq('by default production.* and staging.*', ['production.app.example', 'stage.app.example', 'staging.app.example'].map((n) => neutral.has(path.join(projects, n))), [true, false, true])
    }

    t.section('3. an invalid file is an error naming it, never a fallback to the defaults')
    {
      const hostDir = await temp('devpanel-settings-bad-')
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ selection: { forbiddenPrefixes: [] }, unknown: 1 }))
      let error = null
      try { hostSettings({ hostDir }) } catch (e) { error = e.message }
      t.ok('refused, naming the file and what is wrong', Boolean(error) && error.includes(path.join(hostDir, 'settings.json')) && /forbiddenPrefixes/.test(error) && /additional/.test(error), error)
      await write(path.join(hostDir, 'settings.json'), '{ not json')
      let syntax = null
      try { hostSettings({ hostDir }) } catch (e) { syntax = e.message }
      t.ok('so is a file that does not parse', Boolean(syntax) && syntax.includes(path.join(hostDir, 'settings.json')), syntax)
    }

    t.section('3b. a file that turns invalid under a running process keeps its last valid content')
    {
      const hostDir = await temp('devpanel-settings-stale-')
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ projectsRoot: '/opt/valid' }))
      t.eq('read valid first', hostSettings({ hostDir }).projectsRoot, '/opt/valid')
      // A key this process's schema does not know: what a newer checkout's setting looks like to an older service.
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ projectsRoot: '/opt/newer', aKeyOfANewerVersion: 'x' }))
      const warned = []
      const warn = console.warn
      console.warn = (m) => warned.push(String(m))
      let held, again
      try { held = hostSettings({ hostDir }); again = hostSettings({ hostDir }) } finally { console.warn = warn }
      t.eq('the last valid settings stay in force, and say they are stale', [held.projectsRoot, /additional/.test(held.stale?.error ?? ''), again.projectsRoot], ['/opt/valid', true, '/opt/valid'])
      t.eq('said once for the edit, naming the file', [warned.length, warned[0]?.includes(path.join(hostDir, 'settings.json'))], [1, true])
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ projectsRoot: '/opt/corrected' }))
      const corrected = hostSettings({ hostDir })
      t.eq('a corrected file is read again', [corrected.projectsRoot, corrected.stale ?? null], ['/opt/corrected', null])
    }

    t.section('4. a pending host move: its carried settings, only under the default host directory')
    {
      const root = await temp('devpanel-settings-pending-')
      await write(path.join(root, 'tools/host-move/files/settings.json'), JSON.stringify({ projectsRoot: '/opt/carried', testDrive: { confinement: { user: 'app', home: '/var/app' } } }))
      await write(path.join(root, 'tools/host-move/manifest.json'), JSON.stringify({ entries: [{ from: 'tools/host-move/files/settings.json', to: 'host:settings.json' }] }))
      const pending = hostSettings({ root, env: {} })
      t.eq('the carried file is in force, and says so', [pending.pending, pending.file, pending.projectsRoot], [true, path.join(root, 'tools/host-move/files/settings.json'), '/opt/carried'])
      t.eq('an explicit host directory never reads the checkout\'s carried files', [hostSettings({ root, env: { [HOST_CONFIG_ENV]: '/nonexistent/host' } }).pending, pendingCarry('host:settings.json', { root, env: { [HOST_CONFIG_ENV]: 'x' } })], [false, null])
      await write(path.join(root, 'host-config/settings.json'), JSON.stringify({ projectsRoot: '/opt/installed' }))
      t.eq('once installed, the host-config file wins', [hostSettings({ root, env: {} }).pending, hostSettings({ root, env: {} }).projectsRoot], [false, '/opt/installed'])
    }

    t.section('5. the test-drive unit user: the project\'s, else the host settings\', else refused')
    {
      t.eq('the project\'s wins', withConfinementDefaults({ user: 'svc', home: '/var/svc', readOnly: ['/x'] }, { user: 'app', home: '/var/app' }), { user: 'svc', home: '/var/svc', readOnly: ['/x'] })
      t.eq('the host settings fill what it omits', withConfinementDefaults({ readOnly: ['/x'] }, { user: 'app', home: '/var/app' }), { readOnly: ['/x'], user: 'app', home: '/var/app' })
      const none = withConfinementDefaults({}, { user: null, home: null })
      let refused = null
      try { managedRemoteCommand('/opt/c', { id: 'x', kind: 'candidate', run: 'true' }, false, { control: controlDir('/opt/c'), units: {}, confinement: none }) } catch (e) { refused = e.message }
      t.ok('with neither, a candidate command is refused rather than run as some built-in account', /confinement\.user and \.home/.test(refused ?? ''), refused)
      t.ok('a privileged command needs no unit user', managedRemoteCommand('/opt/c', { id: 'p', kind: 'privileged', run: 'true' }, false, { control: controlDir('/opt/c'), units: {}, confinement: none }).includes('unshare'))
    }

    {
      const hostDir = await temp('devpanel-settings-stores-')
      t.eq('no run stores by default', hostSettings({ hostDir }).runGitStores, [])
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ runGitStores: ['one.example-project'] }))
      t.eq('only the configured projects use dedicated stores', hostSettings({ hostDir }).runGitStores, ['one.example-project'])
      const invalid = await temp('devpanel-settings-stores-invalid-')
      await write(path.join(invalid, 'settings.json'), JSON.stringify({ runGitStores: ['../other-project'] }))
      let message
      try { hostSettings({ hostDir: invalid }) } catch (e) { message = e.message }
      t.ok('a store must name a project', /runGitStores/.test(message))
    }

    t.section('6. the full verification: the block schedules it, without it the cycle is off')
    {
      const root = await temp('devpanel-settings-fv-root-')
      t.eq('absent: off', hostSettings({ root, hostDir: path.join(root, 'host-config'), env: {} }).fullVerification, null)
      const hostDir = await temp('devpanel-settings-fv-')
      await write(path.join(hostDir, 'settings.json'), JSON.stringify({ fullVerification: { at: '06:00', timeZone: 'Europe/Berlin' } }))
      t.eq('the block is read as written', hostSettings({ hostDir }).fullVerification, { at: '06:00', timeZone: 'Europe/Berlin' })
      // Each in a directory of its own: a file that turns invalid after a valid read keeps its last valid content (3b).
      const refusal = async (block) => {
        const fresh = await temp('devpanel-settings-fv-bad-')
        await write(path.join(fresh, 'settings.json'), JSON.stringify({ fullVerification: block }))
        try { hostSettings({ hostDir: fresh }); return null } catch (e) { return e.message }
      }
      t.ok('a time that is not HH:MM is refused', /fullVerification/.test(await refusal({ at: '6:00', timeZone: 'Europe/Berlin' }) ?? ''))
      t.ok('a zone the runtime does not know is refused', /fullVerification\/timeZone/.test(await refusal({ at: '06:00', timeZone: 'Nowhere/Elsewhere' }) ?? ''))
      t.ok('both keys are required together', /fullVerification/.test(await refusal({ at: '06:00' }) ?? '') && /fullVerification/.test(await refusal({ timeZone: 'Europe/Berlin' }) ?? ''))
      t.ok('a negative delivery count is refused', /afterDeliveries/.test(await refusal({ afterDeliveries: -1 }) ?? ''))
      t.ok('a negative reminder is refused', /remindAfterDays/.test(await refusal({ remindAfterDays: -1 }) ?? ''))

      t.section('6b. the delivery trigger: 10 by default, a block may hold the count alone, 0 turns it off')
      t.eq('absent: no cycle starts by itself, a reminder after 7 days, its waits bounded at 240 minutes', hostSettings({ root, hostDir: path.join(root, 'host-config'), env: {} }).verificationTrigger, { afterDeliveries: 0, remindAfterDays: 7, maxWaitMinutes: 240 })
      t.eq('a schedule alone keeps the defaults', hostSettings({ hostDir }).verificationTrigger, { afterDeliveries: 0, remindAfterDays: 7, maxWaitMinutes: 240 })
      const countOnly = await temp('devpanel-settings-fv-count-')
      await write(path.join(countOnly, 'settings.json'), JSON.stringify({ fullVerification: { afterDeliveries: 3 } }))
      t.eq('the count alone: no schedule, the trigger as written', [hostSettings({ hostDir: countOnly }).fullVerification, hostSettings({ hostDir: countOnly }).verificationTrigger], [null, { afterDeliveries: 3, remindAfterDays: 7, maxWaitMinutes: 240 }])
      const boundOnly = await temp('devpanel-settings-fv-bound-')
      await write(path.join(boundOnly, 'settings.json'), JSON.stringify({ fullVerification: { maxWaitMinutes: 30 } }))
      t.eq('the wait bound alone: the count keeps its default', hostSettings({ hostDir: boundOnly }).verificationTrigger, { afterDeliveries: 0, remindAfterDays: 7, maxWaitMinutes: 30 })
    }
  } finally {
    await Promise.all(temps.map((d) => fs.rm(d, { recursive: true, force: true })))
  }
}
