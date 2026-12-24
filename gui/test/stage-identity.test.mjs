import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { systemClock } from '../server/runtime/clock.mjs'
import { withStageInstance } from '../server/runtime/checks/stage-instance.mjs'
import { instanceName, CREATE_ID, START_ID } from '../server/runtime/instance-drive.mjs'
import { destroyRunInstances, holdsInstance, LOCAL_HOST } from '../server/runtime/stage-instances.mjs'
import { onStageBase } from '../server/runtime/stored-results/dependencies.mjs'
import { shellQuote } from '../server/runtime/ssh.mjs'

export const name = 'Base service identity across stage-instance drives'
export default async function (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-stage-identity-'))
  const slotsDir = path.join(dir, 'slots')
  const runId = randomUUID()
  const name = instanceName(runId)
  const root = path.join(dir, name)
  const file = path.join(dir, 'base')
  const write = s => fs.writeFile(file, s)
  const instance = {
    name, root, max: 1, ids: { load: 'load', restart: 'restart', ready: 'ready' },
    create: { id: CREATE_ID }, start: { id: START_ID }, destroy: { run: 'rmdir ' + shellQuote(root) },
    baseIdentity: 'cat ' + shellQuote(file)
  }
  const common = { host: LOCAL_HOST, clock: systemClock, signal: new AbortController().signal,
    runDir: dir, runId, driveTiming: { slotsDir } }
  const target = { kind: 'local', tier: 'modules', stageInstance: instance,
    commands: ['load', 'restart', 'ready', 'test'].map(id => ({ id })) }
  let drives = 0
  const drive = async (rest = {}, during = null) => {
    const result = { dir: 'checks/001', result: 'unavailable', commands: [] }
    await withStageInstance({ ...common, target: { ...target, stageInstance: { ...instance, ...rest } }, result }, async driven => {
      drives++
      if (result.stageInstance.fresh) await fs.mkdir(root)
      result.commands = driven.commands.map(({ id }) => ({ id, passed: true, exitCode: 0 }))
      result.result = 'passed'
      await during?.()
    })
    return result
  }
  try {
    await write('generation-one')
    const first = await drive()
    const id = first.stageInstance.baseIdentity
    t.ok('only a digest is recorded', /^[0-9a-f]{64}$/.test(id) && !JSON.stringify(first).includes('generation-one'))
    const second = await drive()
    t.eq('an unchanged base keeps its instance', [second.stageInstance.baseIdentity, second.stageInstance.fresh], [id, false])
    await write('generation-two')
    const third = await drive()
    t.eq('a new generation replaces a warm instance', [third.stageInstance.fresh, third.stageInstance.replaced?.reason], [true, 'stage-base-changed'])
    t.ok('new base has a different cache key', onStageBase('a', id) !== onStageBase('a', third.stageInstance.baseIdentity))
    t.eq('unknown base or missing dependencies cannot enter the cache', [onStageBase(null, id), onStageBase('a', null)], [null, null])
    const refusal = await drive({ expectedBaseIdentity: id }).catch(e => e)
    t.ok('do not run comparison commands after an intervening replacement', drives === 3 && /changed between checks/.test(refusal.message))
    const changed = await drive({}, () => write('generation-three'))
    t.eq('a replacement during the command invalidates even a pass',
      [changed.result, changed.stageInstance.baseChanged, changed.stageInstance.destroyed?.passed, holdsInstance(name)], ['unavailable', true, true, false])
    for (const script of ['false', 'true']) {
      const error = await drive({ baseIdentity: script }).catch(e => e)
      t.ok('unreadable or empty marker releases slot', /could not be read/.test(error.message) && !holdsInstance(name))
    }
    const last = await drive({}, () => write(''))
    t.eq('unreadable after commands is unavailable', [last.result, holdsInstance(name)], ['unavailable', false])
  } finally {
    await destroyRunInstances(runId, { reason: 'test-complete', slotsDir })
    await fs.rm(dir, { recursive: true, force: true })
  }
}
