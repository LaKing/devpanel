import { embeddedJson, scanJson, segments } from '../src/structured-text.js'

export default async function (t) {
  t.section('prose and JSON are told apart')
  const prompt = 'Audit this.\n\n### issue\n{\n  "id": "x",\n  "note": "a } inside a string"\n}\n\n### reports\n[\n  { "response": "```json\\n{\\"fit\\": true}\\n```" }\n]\nReturn JSON.'
  const parts = segments(prompt)
  t.eq('headings stay prose, bare JSON becomes data', parts.map((p) => p.type), ['markdown', 'json', 'markdown', 'json', 'markdown'])
  t.eq('a brace inside a string does not end the object', parts[1].value.note, 'a } inside a string')
  t.eq('nothing is lost', parts.map((p) => p.type === 'json' ? p.source : p.text).join('').replace(/\s/g, ''), prompt.replace(/\s/g, ''))
  t.eq('fenced JSON is data', segments('Result:\n```json\n{"verdict": "approved"}\n```\n').map((p) => p.type), ['markdown', 'json'])
  t.eq('an unlabelled fence that parses is data', segments('```\n[1, 2]\n```').map((p) => p.type), ['json'])
  t.eq('a fence that does not parse stays prose', segments('```json\n{ nope\n```').map((p) => p.type), ['markdown'])
  t.eq('a Markdown link at a line start is not JSON', segments('[docs](https://a.b)\nmore').map((p) => p.type), ['markdown'])
  t.eq('JSON followed by text on its closing line stays prose', segments('{"a": 1} and more').map((p) => p.type), ['markdown'])
  t.eq('an unbalanced bracket is found as such', scanJson('{"a": [1, 2}', 0), -1)

  t.section('literal Git patches in formatted prompts')
  const patch = [
    'diff --git a/a b/a', 'index abc..def 100644', '--- a/a', '+++ b/a', '@@ -1,2 +1,4 @@',
    ' ', '-  old', '+  new', '+\t**literal**', '+### heading', '\\ No newline at end of file',
    'diff --git a/b b/b', 'new file mode 100644', '--- /dev/null', '+++ b/b', '@@ -0,0 +1 @@', '+  {}'
  ].join('\r\n')
  const options = { diffs: true }
  const before = '- Review\n\n### revision.diff\nComplete patch against the base\n'
  const after = '[inline diff truncated]\n\n### checks.latest\n{"ok":true}'
  const mixed = segments(before + patch + '\r\n' + after, options)
  t.eq('the next section and its JSON remain outside the patch', mixed.map(p => p.type), ['markdown', 'diff', 'markdown', 'json'])
  t.eq('multiple files, indentation, signs and line endings survive', mixed[1].text, patch + '\r\n')
  t.eq('the truncation notice stays visible as prose', mixed[2].text, '[inline diff truncated]\n\n### checks.latest\n')
  t.eq('no final newline is invented', segments(patch, options), [{ type: 'diff', text: patch }])
  const excerpt = '--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+  hello\n'
  t.eq('copied file pairs work without Git metadata', segments(excerpt + '### Next', options)[0], { type: 'diff', text: excerpt })
  t.eq('an isolated file label stays prose', segments('--- a/note\n+ Item', options)[0].type, 'markdown')
  t.eq('an empty separator ends the patch before a real list', segments(patch + '\n\n- Next', options)[1].text.trim(), '- Next')
  t.eq('a fenced example stays in its own Markdown block', segments('```text\n' + patch + '\n```', options).map(p => p.type), ['markdown'])
  t.eq('ordinary lists are not patches', segments('+ One\n+ Two\n\n- Three', options).map(p => p.type), ['markdown'])
  t.eq('other structured views retain the default renderer', segments(patch).map(p => p.type), ['markdown'])

  t.section('strings holding JSON are recognised')
  t.eq('a JSON object in a string', embeddedJson(' {"a": 1} '), { a: 1 })
  t.eq('prose is not', embeddedJson('{not json}'), undefined)
  t.eq('a bare number is not unfolded', embeddedJson('3'), undefined)
}
