// The expressions of strategy YAML (`when:` / `until:`): a deliberately tiny evaluator (`&&`, `!`, `==`), never code,
// and the path lookup that prompt templates share with it.

// --- declarative expression evaluation --------------------------------------

export const resolvePath = (ctx, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), ctx)

const literal = (raw) => (raw === 'true' ? true : raw === 'false' ? false : raw.replace(/^['"]|['"]$/g, ''))

/** Deliberately tiny: configuration must never carry executable code. */
export function evaluate (expression, ctx) {
  if (!expression) return false
  return expression.split('&&').map((s) => s.trim()).every((term) => {
    if (term.startsWith('!')) return !resolvePath(ctx, term.slice(1).trim())
    const eq = term.split('==')
    if (eq.length === 2) return resolvePath(ctx, eq[0].trim()) === literal(eq[1].trim())
    return Boolean(resolvePath(ctx, term))
  })
}
