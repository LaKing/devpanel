import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stageInputs, sameStageInputs } from '../server/runtime/instance-inputs.mjs'
import { runOne } from '../server/runtime/checks.mjs'

export const name = 'Full verification — compare the stage inputs of fresh instances'

export default async function (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-inputs-'))
  try {
    const golden = 'v-20261213T024311Z'
    const release = '0'.repeat(12)
    const receipt = 'base release ' + release + ': framework and application'
    const creation = 'stage-instance: created first at /tmp/first from /x (golden ' + golden + ', 42 shared read-only paths)'
    const id = 'instance-create'
    const command = { run: 'make-instance', id, timeoutSeconds: 30 }
    const stdout = 'x'.repeat(3000) + '\r\n' + receipt + '\r\n' + creation + '\r\n'
    const record = await runOne({
      command, dir, clock: Date, cwd: dir,
      spawn: () => ({ command: process.execPath, args: ['-e', 'process.stdout.write(' + JSON.stringify(stdout) + ')'] })
    })
    t.eq('the command proof survives truncation of the preview', [record.passed, record.stdout, record.stageInputs],
      [true, 'x'.repeat(2000), { release, name: 'first', root: '/tmp/first', golden, shared: '42' }])
    const check = (s, name = 'first') => ({
      stageInstance: { name, root: '/tmp/' + name },
      commands: [{ id, passed: true, stageInputs: stageInputs(s) }]
    })
    const both = s => sameStageInputs(check(s), check(s.replaceAll('first', 'second'), 'second'))
    t.eq('providers with neither marker, one marker or both', ['created', receipt, creation, stdout].map(both), [true, true, true, true])
    t.eq('duplicates and malformed markers cannot agree with themselves', [
      stdout + receipt, stdout + creation, 'base release : no readable receipt', 'stage-instance: created wrong'
    ].map(both), [false, false, false, false])
    const inputs = check(stdout)
    t.eq('same version with wrong name, root or shared path count', [
      creation.replace('first', 'second'), creation.replace('/tmp/', '/home/'), creation.replace('42', '43')
    ].map(line => sameStageInputs(inputs, check(receipt + '\n' + line))), [false, false, false])
    t.eq('the final create after a stale instance supplies the evidence', sameStageInputs(inputs, {
      stageInstance: inputs.stageInstance, commands: [{ ...record, passed: false }, record]
    }), true)
    t.eq('a failed last create cannot vouch for a previous one', sameStageInputs(inputs, {
      stageInstance: inputs.stageInstance, commands: [record, { ...record, passed: false }]
    }), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
