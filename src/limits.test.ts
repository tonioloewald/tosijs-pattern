/**
 * A step is a bounded amount of work, and a budget stops work before it happens.
 *
 * The engine's promise is that its cost is bounded by the caller's step budget. That holds only
 * if (1) nothing a pattern supplies can make ONE step arbitrarily expensive, (2) no scan runs
 * ahead of its charge, and (3) the caller can read what was spent, whichever operation ran and
 * however it ended. Each row was written against a defect found in 0.1.0 or in a fix of it.
 */
import { describe, expect, test } from 'bun:test'
import { pattern, fromJSON, fromRegex, Pattern, PatternError, PatternBudgetError, RegexRefusal, LIMITS, type Node } from './index'
import { capturing } from './nodes'
import { built } from './engine'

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

  // The builder and fromJSON are not the only way in: a pattern can be made from nodes. It goes
  // through the same door as JSON, when it is made.
  test('a pattern built from nodes directly is held to the limits', () => {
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
    for (const node of nodes) expect(() => new Pattern(node)).toThrow(PatternError)
    // one of the library's own nodes is taken as it is, and a valid foreign one is copied
    const own = pattern.digits().as('n')
    expect(new Pattern(own.node).node).toBe(own.node)
    const foreign = { kind: 'capture', name: 'n', item: { kind: 'anyChar' } } as Node
    const made = new Pattern(foreign)
    expect(made.node).not.toBe(foreign)
    expect(made.node).toEqual(foreign)
    expect(Object.isFrozen(foreign)).toBe(false) // the caller's object is left alone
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

describe('the limits are what the docs say, and cannot be moved', () => {
  test('the numbers', () => {
    expect(LIMITS).toEqual({ delimiter: 64, quotes: 8, name: 100, depth: 200, size: 1_000_000, text: 16_000_000 })
    expect(Object.isFrozen(LIMITS)).toBe(true)
  })
  test('exactly at each limit is accepted, by the builder and by fromJSON', () => {
    const d = 'a'.repeat(LIMITS.delimiter)
    const q = '"\'`~^|!?'.slice(0, LIMITS.quotes)
    const n = 'n'.repeat(LIMITS.name)
    expect(q.length).toBe(LIMITS.quotes)
    for (const json of [
      { kind: 'quoted', quote: d, escape: d },
      { kind: 'balanced', open: d, close: ')', quotes: q, escape: d },
      { kind: 'balanced', open: '(', close: d, quotes: q, escape: null },
      { kind: 'capture', name: n, item: { kind: 'anyChar' } },
      { kind: 'columns', names: [n], widths: [1], separator: null },
    ])
      expect(fromJSON(json).toJSON()).toEqual(json as Node)
    expect(pattern.balanced('(', ')', { quotes: q }).toJSON()).toMatchObject({ quotes: q })
    expect(pattern.quoted('"', { escape: d }).toJSON()).toMatchObject({ escape: d })
  })
  test('a delimiter is counted in UTF-16 units, and the refusal says what to write instead', () => {
    const astral = '\u{1F600}'.repeat(LIMITS.delimiter / 2 + 1) // 33 characters, 66 units
    expect(() => pattern.quoted(astral)).toThrow(/66 UTF-16 units.*at most 64.*pattern\.text/)
    expect(() => pattern.quoted('"', { escape: 5 as unknown as string })).toThrow(PatternError)
  })
  test('"none" is null or undefined, as before', () => {
    const none = null as unknown as undefined
    expect(pattern.quoted('"', { escape: none }).parse('"a"').ok).toBe(true)
    expect(pattern.balanced('(', ')', { escape: none }).parse('(a)').ok).toBe(true)
    expect(pattern.balanced('(', ')', { quotes: none }).parse('(a)').ok).toBe(true)
    // a node built by hand may leave the optional field out
    expect(new Pattern({ kind: 'quoted', quote: '"' } as Node).parse('"a"').ok).toBe(true)
    expect(new Pattern({ kind: 'balanced', open: '(', close: ')', quotes: '' } as Node).parse('(a)').ok).toBe(true)
  })
  test('a name is an identifier for a pattern built from nodes too (the engine keys objects by it)', () => {
    const row: Node = { kind: 'columns', names: ['isAdmin', 'b'], widths: [1, 1], separator: null }
    const hostile = (): Pattern =>
      new Pattern({
        kind: 'sequence',
        items: [
          { kind: 'capture', name: 'a', item: { kind: 'anyChar' } },
          { kind: 'capture', name: '__proto__', item: row },
        ],
      })
    expect(hostile).toThrow(PatternError)
    expect(() => new Pattern({ kind: 'capture', name: 'not a name', item: { kind: 'anyChar' } })).toThrow(PatternError)
    expect(() => new Pattern({ kind: 'columns', names: ['__proto__'], widths: [1], separator: null })).toThrow(PatternError)
  })
  test('a regex whose group name is too long is refused by the translator, with a code', () => {
    const source = `(?<${'n'.repeat(LIMITS.name + 1)}>\\d+)`
    let refusal: unknown
    try {
      fromRegex(new RegExp(source))
    } catch (e) {
      refusal = e
    }
    expect(refusal).toBeInstanceOf(RegexRefusal)
    expect((refusal as RegexRefusal).code).toBe('capture-name')
    expect(fromRegex(new RegExp(`(?<${'n'.repeat(LIMITS.name)}>\\d+)`)).find('a12')?.text).toBe('12')
  })
})

describe('every column and every failure is paid for', () => {
  // 0.1.0 and the first fix: a line that ended early visited every remaining column for no steps.
  test('a fixed-width row costs a step a column, however short the line', () => {
    const names = Array.from({ length: 500 }, (_, i) => `c${i}`)
    const row = fromJSON({ kind: 'columns', names, widths: names.map(() => 1), separator: null })
    expect(row.parse('x').steps).toBeGreaterThanOrEqual(names.length)
    const rows = fromJSON({ kind: 'separatedBy', item: row.toJSON(), separator: { kind: 'literal', text: '\n' }, min: 0, trailing: true })
    expect(() => rows.parse('x\n'.repeat(300), { maxSteps: 2_000 })).toThrow(PatternBudgetError)
  })
  // Counted, never timed: a failed check used to build its message again each time, a cost the
  // size of the pattern's own text (a long literal, a long label, a separator's description).
  const messagesFor = (run: () => unknown): number => {
    const before = built.messages
    run()
    return built.messages - before
  }
  test('a failed check builds its message once per node, not once per failure', () => {
    const long = 'z'.repeat(50_000)
    const cases: [string, Pattern, string][] = [
      ['look-behind of a long literal', fromJSON({ kind: 'sequence', items: [{ kind: 'precededBy', item: { kind: 'literal', text: long } }, { kind: 'literal', text: 'q' }] }), 'a'.repeat(2_000)],
      ['negative look-ahead of a long label', pattern.ifNotFollowedBy(pattern.charIn('a' + 'q'.repeat(50_000))).text('z'), 'a'.repeat(2_000)],
      ['a missing separator', pattern.columns(['a', 'b'], { separatedBy: pattern.text('|').oneOf(...Array.from({ length: 200 }, (_, i) => `k${i}`)) }), 'x\n'.repeat(2_000)],
      ['an unclosed quote', pattern.quoted('"'), '"abc'],
    ]
    for (const [name, p, input] of cases) {
      p.findAll(input, { maxSteps: 1e9 }) // the first run builds each message once
      expect([name, messagesFor(() => p.findAll(input, { maxSteps: 1e9 }))]).toEqual([name, 0])
    }
  })
  test('a long literal is shown by its start', () => {
    const r = pattern.text('z'.repeat(5_000)).parse('a')
    expect(r.ok).toBe(false)
    expect(r.ok ? '' : r.error.message.length).toBeLessThan(200)
    expect(r.ok ? '' : r.error.message).toContain('5000 characters')
  })
})

describe('capturing(): whether a repetition keeps its items', () => {
  const cap: Node = { kind: 'capture', name: 'c', item: { kind: 'anyChar' } }
  const plain: Node = { kind: 'anyChar' }
  // A wrong answer here loses captures silently: a repetition's value becomes [].
  test('a capture anywhere inside counts, through every kind that holds a node', () => {
    const holding: [string, (inner: Node) => Node][] = [
      ['sequence, last item', (x) => ({ kind: 'sequence', items: [plain, plain, x] })],
      ['oneOf, last option', (x) => ({ kind: 'oneOf', options: [plain, plain, x] })],
      ['repeat', (x) => ({ kind: 'repeat', item: x, min: 0, max: null })],
      ['followedBy', (x) => ({ kind: 'followedBy', item: x })],
      ['notFollowedBy', (x) => ({ kind: 'notFollowedBy', item: x })],
      ['precededBy', (x) => ({ kind: 'precededBy', item: x })],
      ['notPrecededBy', (x) => ({ kind: 'notPrecededBy', item: x })],
      ['describedAs', (x) => ({ kind: 'describedAs', label: 'l', item: x })],
      ['startAt', (x) => ({ kind: 'startAt', item: x })],
      ['until', (x) => ({ kind: 'until', item: x })],
      ['separatedBy, its item', (x) => ({ kind: 'separatedBy', item: x, separator: plain, min: 0 })],
      ['separatedBy, its separator', (x) => ({ kind: 'separatedBy', item: plain, separator: x, min: 0 })],
      ['columns, its separator', (x) => ({ kind: 'columns', names: ['a', 'b'], widths: null, separator: x })],
    ]
    for (const [name, wrap] of holding) {
      expect([name, capturing(wrap(cap))]).toEqual([name, true])
      expect([name, capturing(wrap(plain))]).toEqual([name, false])
      // and two levels down
      expect([name, capturing({ kind: 'sequence', items: [plain, wrap(cap)] })]).toEqual([name, true])
    }
    expect(capturing(cap)).toBe(true)
    for (const kind of ['literal', 'chars', 'anyChar', 'start', 'end', 'lineStart', 'lineEnd', 'quoted', 'balanced', 'indentedBlock', 'number', 'integer'])
      expect([kind, capturing({ kind } as Node)]).toEqual([kind, false])
  })
  test('a captured repetition keeps each item’s captures, wherever in the item they are', () => {
    const list = (p: Pattern, input: string) => {
      const r = p.parse(input)
      return r.ok ? r.captures.list : r.error.message
    }
    expect(list(pattern.oneOrMore(pattern.oneOf(pattern.letter(), pattern.digit().as('d'))).as('list'), '1')).toEqual([{ d: '1' }])
    expect(list(pattern.oneOrMore(pattern.letter().digit().as('d')).as('list'), 'a1b2')).toEqual([{ d: '1' }, { d: '2' }])
    expect(list(pattern.oneOrMore(pattern.optional(pattern.digit().as('d')).letter()).as('list'), '1ab')).toEqual([{ d: '1' }, 'b'])
    // nothing captures: the value is the text
    expect(list(pattern.oneOrMore(pattern.letter().digit()).as('list'), 'a1b2')).toBe('a1b2')
  })
})

describe('the meter, at its edges', () => {
  test('parse and find are metered when the budget stops them, as findAll is', () => {
    for (const run of [
      (meter: { steps: number }) => pattern.anyChars().parse('x'.repeat(10_000), { maxSteps: 500, meter }),
      (meter: { steps: number }) => pattern.anyChars().text('!').find('x'.repeat(10_000), { maxSteps: 500, meter }),
      (meter: { steps: number }) => pattern.anyChars().text('!').occursIn('x'.repeat(10_000), { maxSteps: 500, meter }),
    ]) {
      const meter = { steps: 0 }
      expect(() => run(meter)).toThrow(PatternBudgetError)
      expect(meter.steps).toBeGreaterThan(500)
      expect(meter.steps).toBeLessThanOrEqual(502)
    }
  })
  test('a meter that cannot be added to is refused before the call runs', () => {
    const p = pattern.anyChars()
    for (const meter of [Object.freeze({ steps: 0 }), {}, { steps: '5' }, 5, { steps: NaN }])
      for (const use of [
        () => p.parse('x', { meter: meter as { steps: number } }),
        () => p.find('x', { meter: meter as { steps: number } }),
        () => p.findAll('x', { meter: meter as { steps: number } }),
      ])
        expect(use).toThrow(PatternError)
    // and it must not hide the budget error behind a TypeError
    expect(() => p.parse('x'.repeat(10_000), { maxSteps: 10, meter: Object.freeze({ steps: 0 }) })).toThrow(PatternError)
    expect(p.parse('x', { meter: null as unknown as undefined }).ok).toBe(true)
  })
})

