/**
 * A step is a bounded amount of work, and a budget stops work before it happens.
 *
 * The engine's promise is that its cost is bounded by the caller's step budget. That holds only
 * if (1) nothing a pattern supplies can make ONE step arbitrarily expensive, (2) no scan runs
 * ahead of its charge, and (3) the caller can read what was spent, whichever operation ran and
 * however it ended. Each row here fails on 0.1.0.
 */
import { describe, expect, test } from 'bun:test'
import { pattern, fromJSON, Pattern, PatternError, PatternBudgetError, LIMITS, type Node } from './index'

describe('what a pattern holds is bounded, so a step is', () => {
  const long = 'a'.repeat(LIMITS.delimiter + 1)
  const ok = 'a'.repeat(LIMITS.delimiter)

  test('a delimiter longer than the limit is refused by the builder', () => {
    expect(() => pattern.quoted(long)).toThrow(PatternError)
    expect(() => pattern.quoted('"', { escape: long })).toThrow(PatternError)
    expect(() => pattern.balanced(long, ')')).toThrow(PatternError)
    expect(() => pattern.balanced('(', long)).toThrow(PatternError)
    expect(() => pattern.balanced('(', ')', { quotes: '"', escape: long })).toThrow(PatternError)
    // at the limit it is accepted
    expect(pattern.quoted(ok).toJSON()).toMatchObject({ kind: 'quoted' })
    expect(pattern.balanced(ok, ')').toJSON()).toMatchObject({ kind: 'balanced' })
  })

  test('…and by fromJSON, with the path to it', () => {
    const refuse = (json: unknown, path: string) => {
      let message = ''
      try {
        fromJSON(json)
      } catch (e) {
        expect(e).toBeInstanceOf(PatternError)
        message = (e as Error).message
      }
      expect(message).toContain(path)
    }
    refuse({ kind: 'quoted', quote: long, escape: null }, '$.quote')
    refuse({ kind: 'quoted', quote: '"', escape: long }, '$.escape')
    refuse({ kind: 'balanced', open: long, close: ')', quotes: '', escape: null }, '$.open')
    refuse({ kind: 'balanced', open: '(', close: long, quotes: '', escape: null }, '$.close')
    refuse({ kind: 'balanced', open: '(', close: ')', quotes: '', escape: long }, '$.escape')
    refuse({ kind: 'sequence', items: [{ kind: 'balanced', open: '(', close: long, quotes: '', escape: null }] }, '$.items[0].close')
  })

  test('the quote characters balanced() skips are a short list', () => {
    const many = '"\'`'.padEnd(LIMITS.quotes + 1, '~')
    expect(() => pattern.balanced('(', ')', { quotes: many })).toThrow(PatternError)
    expect(() => fromJSON({ kind: 'balanced', open: '(', close: ')', quotes: many, escape: null })).toThrow(PatternError)
    expect(pattern.balanced('(', ')', { quotes: '"\'`' }).parse('(a ")" b)').ok).toBe(true)
  })

  // The builder and fromJSON are not the only way in: a pattern can be made from nodes.
  test('a pattern built from nodes directly is held to the limits when it is first used', () => {
    const nodes: Node[] = [
      { kind: 'quoted', quote: long, escape: null },
      { kind: 'quoted', quote: '"', escape: long },
      { kind: 'balanced', open: long, close: ')', quotes: '', escape: null },
      { kind: 'balanced', open: '(', close: long, quotes: '', escape: null },
      { kind: 'balanced', open: '(', close: ')', quotes: '', escape: long },
      { kind: 'balanced', open: '(', close: ')', quotes: 'q'.repeat(LIMITS.quotes + 1), escape: null },
      { kind: 'capture', name: 'n'.repeat(LIMITS.name + 1), item: { kind: 'anyChar' } },
      { kind: 'columns', names: ['n'.repeat(LIMITS.name + 1)], widths: [1], separator: null },
      // and anywhere inside one
      { kind: 'repeat', item: { kind: 'oneOf', options: [{ kind: 'anyChar' }, { kind: 'quoted', quote: long, escape: null }] }, min: 0, max: null },
    ]
    for (const node of nodes) {
      const p = new Pattern(node)
      for (const use of [() => p.parse('x'), () => p.find('x'), () => p.findAll('x'), () => p.matches('x'), () => p.split('x')])
        expect(use).toThrow(PatternError)
    }
  })

  test('a capture or column name is bounded', () => {
    const name = 'n'.repeat(LIMITS.name + 1)
    expect(() => pattern.digits().as(name)).toThrow(PatternError)
    expect(() => fromJSON({ kind: 'capture', name, item: { kind: 'anyChar' } })).toThrow(PatternError)
    expect(() => pattern.columns([name, 'b'], { separatedBy: ',' })).toThrow(PatternError)
    expect(() => fromJSON({ kind: 'columns', names: [name], widths: [1], separator: null })).toThrow(PatternError)
    expect(pattern.digits().as('n'.repeat(LIMITS.name)).parse('1').ok).toBe(true)
  })
})

describe('nothing is scanned before it is charged', () => {
  const spent = (run: () => unknown): number => {
    try {
      run()
    } catch (e) {
      if (e instanceof PatternBudgetError) return e.steps
      throw e
    }
    return -1
  }
  // 0.1.0 scanned every digit, then charged: the budget error reported 5,000,001 steps.
  test('a number of 5M digits under a 1,000-step budget stops at the budget', () => {
    const digits = '1'.repeat(5_000_000)
    expect(spent(() => pattern.number().parse(digits, { maxSteps: 1_000 }))).toBeLessThanOrEqual(1_001)
    expect(spent(() => pattern.integer().parse(digits, { maxSteps: 1_000 }))).toBeLessThanOrEqual(1_001)
    expect(spent(() => pattern.number().parse('0.' + digits, { maxSteps: 1_000 }))).toBeLessThanOrEqual(1_001)
    expect(spent(() => pattern.number().parse('1e' + digits, { maxSteps: 1_000 }))).toBeLessThanOrEqual(1_001)
  })
  test('a number costs what it did before: one step for the visit and one per character', () => {
    for (const text of ['0', '-12', '3.25', '6.02e23', '1e+9', '-0.5E-3', '12', '7.', '1e', '1e+']) {
      const hit = pattern.number().find(text)!
      expect([text, steps(pattern.number(), text)]).toEqual([text, 1 + hit.text.length])
    }
  })
})

/** The steps one `find` at position 0 takes. */
function steps(p: ReturnType<typeof pattern.number>, text: string): number {
  const meter = { steps: 0 }
  p.find(text, { meter })
  return meter.steps
}

describe('the caller can read what was spent', () => {
  const p = pattern.digits().as('n')
  test('every operation adds its steps to the meter it is given', () => {
    const input = 'a1 b22 c333'
    const each: Record<string, number> = {}
    for (const [name, run] of Object.entries({
      parse: (m: { steps: number }) => pattern.anyChars().parse(input, { meter: m }),
      matches: (m: { steps: number }) => pattern.anyChars().matches(input, { meter: m }),
      find: (m: { steps: number }) => p.find(input, { meter: m }),
      findAll: (m: { steps: number }) => p.findAll(input, { meter: m }),
      occursIn: (m: { steps: number }) => p.occursIn(input, { meter: m }),
      replaceAll: (m: { steps: number }) => p.replaceAll(input, '#', { meter: m }),
      replaceFirst: (m: { steps: number }) => p.replaceFirst(input, '#', { meter: m }),
      split: (m: { steps: number }) => p.split(input, { meter: m }),
    })) {
      const meter = { steps: 0 }
      run(meter)
      each[name] = meter.steps
      expect([name, meter.steps > 0]).toEqual([name, true])
    }
    // the meter is the same count parse() already reports
    expect(each.parse).toBe(pattern.anyChars().parse(input).steps)
    // and it accumulates across calls
    const meter = { steps: 0 }
    p.findAll(input, { meter })
    p.findAll(input, { meter })
    expect(meter.steps).toBe(2 * each.findAll!)
  })
  test('a run the budget stopped has still been metered', () => {
    const meter = { steps: 0 }
    expect(() => pattern.anyChars().findAll('x'.repeat(10_000), { maxSteps: 500, meter })).toThrow(PatternBudgetError)
    expect(meter.steps).toBeGreaterThan(500)
    expect(meter.steps).toBeLessThanOrEqual(502)
  })
})
