import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { claudeDenials } from '../tools/claude-denials.mjs'

export const name = 'Claude tool denials on saved runs, including interrupted turns'

export default async function (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-claude-counts-'))
  const ledger = path.join(dir, 'adapters', 'claude-ledger.jsonl')
  const rows = entries => entries.map(row => JSON.stringify(row) + '\n').join('')
  const started = invocationId => ({ invocationId, phase: 'started' })
  const stream = (id, chunks) => fs.writeFile(path.join(dir, 'live', id + '.jsonl'), rows(chunks.map(text => ({ kind: 'stdout', text }))))
  const call = (id, name = 'Bash') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input: { command: 'secret-argument' } }] } })
  const failure = id => ({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, tool_use_id: id }] } })
  const denial = (id, message) => ({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: id, message })
  try {
    await fs.mkdir(path.dirname(ledger))
    await fs.mkdir(path.join(dir, 'live'))
    await fs.writeFile(ledger, rows([started('done'), { invocationId: 'done', phase: 'completed' }, started('partial')]))
    const full = rows([
      call('a'), call('a'), call('b'), call('c', 'Read'), denial('a', 'A variable in this command cannot be checked'), failure('a'), failure('b'),
      { type: 'result', permission_denials: [{ tool_use_id: 'a', tool_name: 'Bash' }, { tool_use_id: 'c', tool_name: 'Read' }] }
    ])
    await stream('done', [full.slice(0, 7), full.slice(7, -27), full.slice(-27)])
    await stream('partial', [rows([call('a'), denial('a', "grep in '/root/related/example' was blocked.")]).trimEnd()])
    await stream('another-provider', [rows([call('not-claude'), denial('not-claude', 'denied')])])
    const r = await claudeDenials(dir)
    t.eq('counts use distinct ids within each invocation', [r.turns, r.toolCalls, r.bashCalls, r.permissionDenials, r.bashDenials], [2, 4, 3, 3, 2])
    t.eq('a failed command and a permission refusal stay separate', r.otherToolErrors, 1)
    t.eq('a turn with no final result still counts', [r.turnsWithoutResult, r.denialsWithoutResult], [1, 1])
    t.eq('the summary complements the stream without double counting', r.bashReasons, { variable: 1, relatedRoot: 1 })
    t.eq('separate denominators', [r.percentAllToolsDenied, r.percentBashDenied], [75, 66.67])
    t.ok('no arguments or paths in the output', !/secret-argument|\/root\//.test(JSON.stringify(r)))
    await fs.appendFile(ledger, rows([started('gone'), started('bad')]))
    await stream('bad', ['{incomplete\n', rows([denial('unknown', 'Quoted text in this command')])])
    const missing = await claudeDenials(dir)
    t.eq('missing logs, broken lines and unmatched denials suppress rates', [
      missing.missingLogs, missing.unparsedOutputLines, missing.denialsWithoutCall, missing.percentAllToolsDenied, missing.percentBashDenied
    ], [1, 1, 1, null, null])
    await fs.appendFile(ledger, rows([started('../outside')]))
    t.ok('an invocation must be a basename', await claudeDenials(dir).then(() => false, e => /Invalid Claude invocation id/.test(e.message)))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
