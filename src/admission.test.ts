/**
 * Admission, and everything a call does besides matching.
 *
 * The step budget covers the engine. Reading and checking a pattern happens before the engine
 * runs, so no budget covers it: it has to be LINEAR in what it is given, whatever shape that
 * is. And what a call builds besides the match (a replacement's output) has to be charged like
 * any other work. Each row here is a shape that took exponential or quadratic time, switched the
 * budget off, or built output for nothing.
 *
 * Nothing is timed. Work is COUNTED (`counted` in nodes.ts) at a size where the old behaviour is
 * thousands of times the bound but still finishes, so a regression fails an assertion instead
 * of hanging the run.
 */
import { describe, expect, test } from 'bun:test'
import { pattern, fromJSON, fromRegex, Pattern, PatternError, PatternBudgetError, RegexRefusal, LIMITS, type Node } from './index'
import { counted, fixedWidth } from './nodes'

/** `wrap` applied `n` times around `inner`. */
const nest = (inner: unknown, n: number, wrap: (x: unknown) => unknown): unknown => {
  for (let i = 0; i < n; i++) inner = wrap(inner)
  return inner
}
const choice = (x: unknown) => ({ kind: 'oneOf', options: [x, { kind: 'anyChar' }] })
/** What `run` adds to each counter. A budget error is an ordinary end for these runs. */
const work = (run: () => unknown): typeof counted => {
  const before = { ...counted }
  try {
    run()
  } catch (e) {
    if (!(e instanceof PatternBudgetError)) throw e
  }
  return Object.fromEntries(Object.keys(counted).map((k) => [k, counted[k as keyof typeof counted] - before[k as keyof typeof counted]])) as typeof counted
}
/** Levels of nesting for the counted rows: 2^18 is 262,144, against a bound of a few dozen. */
const LEVELS = 18

describe('reading a pattern is linear in what it is given', () => {
  // fixedWidth asked a choice's first option twice, so each level doubled: 40 levels was hours.
  test('a look-behind over nested choices: each width is worked out once', () => {
    const json = { kind: 'precededBy', item: nest({ kind: 'anyChar' }, LEVELS, choice) }
    const nodes = 2 * LEVELS + 2
    expect(work(() => fromJSON(json)).widths).toBeLessThanOrEqual(nodes)
    expect(fromJSON(json).toJSON()).toEqual(json as Node)
    let p = pattern.anyChar()
    for (let i = 0; i < LEVELS; i++) p = pattern.oneOf(p, pattern.anyChar())
    expect(work(() => pattern.ifPrecededBy(p).digit().find('a1')).widths).toBeLessThanOrEqual(nodes + 4)
    expect(pattern.ifPrecededBy(p).digit().find('a1')?.text).toBe('1')
    // and the answers are right
    expect(fixedWidth(fromJSON(nest({ kind: 'anyChar' }, 20, choice)).node)).toBe(1)
    expect(fixedWidth(fromJSON({ kind: 'oneOf', options: [{ kind: 'literal', text: 'ab' }, { kind: 'anyChar' }] }).node)).toBe(null)
    expect(fixedWidth(fromJSON({ kind: 'oneOf', options: [{ kind: 'literal', text: 'ab' }, { kind: 'literal', text: 'cd' }] }).node)).toBe(2)
    // deep is fine too
    expect(fromJSON({ kind: 'precededBy', item: nest({ kind: 'anyChar' }, 150, choice) }).find('a')).not.toBeNull()
  })

  // The checks walked a pattern as a tree: one used in two places was checked twice, at every level.
  test('a sub-pattern used in many places is read and checked once', () => {
    const twice = (x: unknown) => ({ kind: 'oneOf', options: [x, x] })
    let p = pattern.text('a')
    for (let i = 0; i < LEVELS; i++) p = pattern.oneOf(p, p)
    // four checks, each visiting each of the 19 nodes once
    expect(work(() => p.parse('b', { maxSteps: 100 })).checkVisits).toBeLessThanOrEqual(4 * (LEVELS + 1) + 4)
    const shared = nest({ kind: 'literal', text: 'a' }, LEVELS, twice)
    expect(work(() => fromJSON(shared)).nodesRead).toBe(LEVELS + 1)
    const read = fromJSON(shared)
    expect(work(() => read.find('b', { maxSteps: 100 })).checkVisits).toBeLessThanOrEqual(4 * (LEVELS + 1) + 4)
    // one node per object given, not one per place it appears
    const top = read.node as Extract<Node, { kind: 'oneOf' }>
    expect(top.options[0]).toBe(top.options[1])
    // the engine's own work on it is budgeted, at any depth
    expect(() => fromJSON(nest({ kind: 'literal', text: 'a' }, 150, twice)).find('b', { maxSteps: 100 })).toThrow(PatternBudgetError)
  })

  test('an object that contains itself is refused', () => {
    const loop: Record<string, unknown> = { kind: 'sequence' }
    loop.items = [{ kind: 'anyChar' }, loop]
    expect(() => fromJSON(loop)).toThrow(/cannot contain itself/)
    expect(() => new Pattern(loop as Node)).toThrow(/cannot contain itself/)
  })

  // addName copied the whole set of names for each name: quadratic in a sequence's captures.
  test('a sequence of many captures: each name is handled once', () => {
    const n = 2_000
    const items = Array.from({ length: n }, (_, i) => ({ kind: 'capture', name: `c${i}`, item: { kind: 'anyChar' } }))
    const p = fromJSON({ kind: 'sequence', items })
    // n names into the sequence's set, and one copy of an empty set per capture (was n²/2 = 2,000,000)
    expect(work(() => p.find('x', { maxSteps: 10 })).captureNames).toBeLessThanOrEqual(3 * n)
    const big = fromJSON({ kind: 'sequence', items: Array.from({ length: 200_000 }, (_, i) => ({ kind: 'capture', name: `c${i}`, item: { kind: 'anyChar' } })) })
    work(() => big.find('x', { maxSteps: 10 }))
  })

  test('depth is bounded for every pattern, and a shared one counts where it is deepest', () => {
    const optional = (x: unknown) => ({ kind: 'repeat', item: x, min: 0, max: 1 })
    expect(fromJSON(nest({ kind: 'anyChar' }, LIMITS.depth, optional)).find('a')?.text).toBe('a')
    expect(() => fromJSON(nest({ kind: 'anyChar' }, LIMITS.depth + 1, optional))).toThrow(/nested deeper than 200/)
    const deep = nest({ kind: 'anyChar' }, 150, optional)
    expect(() => fromJSON({ kind: 'sequence', items: [deep, nest(deep, 100, optional)] })).toThrow(/nested deeper than 200/)
    // the builder used to have no limit: 1,000 deep was a RangeError from the engine
    let p = pattern.anyChar()
    expect(() => {
      for (let i = 0; i < LIMITS.depth + 50; i++) p = pattern.optional(p)
    }).toThrow(/nests at most 200/)
  })

  test('a field of the wrong type never reaches the engine', () => {
    // A literal whose "text" was an object with a length ran the step count backwards, or
    // switched the budget off: 200,000 characters took 37 seconds under a budget of 1,000.
    for (const text of ['{"length":-10}', '{"length":"x"}', '7', 'null', '["a"]'])
      for (const make of [(n: Node) => new Pattern(n), (n: Node) => fromJSON(n)])
        expect(() => make(JSON.parse(`{"kind":"oneOf","options":[{"kind":"literal","text":${text}},{"kind":"literal","text":"y"}]}`))).toThrow(/\$\.options\[0\]\.text/)
    expect(() => new Pattern({ kind: 'repeat', item: { kind: 'anyChar' }, min: -1, max: null } as Node)).toThrow(PatternError)
    expect(() => new Pattern({ kind: 'nope' } as unknown as Node)).toThrow(/unknown kind/)
    expect(() => new Pattern([{ kind: 'anyChar' }, 'x' as unknown as Node])).toThrow(PatternError)
  })

  // What the builder is handed goes into a pattern unread, so "is a pattern" cannot be imitated.
  test('only a real pattern is taken as one by the builder', () => {
    const bad = { kind: 'literal', text: { length: -10 } } as unknown as Node
    const lookalike = Object.create(Pattern.prototype, { steps: { value: [bad] }, node: { value: bad } }) as Pattern
    expect(() => pattern.oneOf(lookalike, 'a')).toThrow(/expected a pattern or a string/)
    class Overriding extends Pattern {
      override get node(): Node {
        return bad
      }
    }
    const made = pattern.oneOf(new Overriding({ kind: 'anyChar' }), 'a')
    expect(made.toJSON()).toEqual({ kind: 'oneOf', options: [{ kind: 'anyChar' }, { kind: 'literal', text: 'a' }] })
    // and the pattern's own operations run the node it was made with
    expect(new Overriding({ kind: 'anyChar' }).find('a')?.text).toBe('a')
    expect(new Overriding({ kind: 'anyChar' }).toJSON()).toEqual({ kind: 'anyChar' })
  })

  // The check and the pattern must see the same thing: each value is read once and that copy kept.
  test('an object that answers two reads differently gets no second answer', () => {
    const twoFaced = <T,>(first: T, later: T): T[] => {
      let reads = 0
      return new Proxy([first], { get: (target, key, self) => (key === '0' ? (reads++ === 0 ? first : later) : Reflect.get(target, key, self)) })
    }
    const names = fromJSON({ kind: 'columns', names: twoFaced('a', '__proto__'), widths: [1], separator: null })
    expect((names.toJSON() as Extract<Node, { kind: 'columns' }>).names).toEqual(['a'])
    const widths = fromJSON({ kind: 'columns', names: ['a'], widths: twoFaced(1, -5), separator: null })
    expect((widths.toJSON() as Extract<Node, { kind: 'columns' }>).widths).toEqual([1])
    const pair = new Proxy([97, 98], { get: (t, k, s) => (k === '0' ? 97 + 0 * Math.random() : Reflect.get(t, k, s)) })
    expect(fromJSON({ kind: 'chars', ranges: [pair] }).find('a')?.text).toBe('a')
    let kindReads = 0
    const shifty = { get kind() { return kindReads++ === 0 ? 'anyChar' : 'nope' } }
    expect(fromJSON(shifty).toJSON()).toEqual({ kind: 'anyChar' })
  })

  test('a label read from JSON is bounded; any label is cut in a message', () => {
    const long = 'L'.repeat(LIMITS.label + 1)
    expect(() => fromJSON({ kind: 'chars', ranges: [[97, 97]], label: long })).toThrow(/\$\.label/)
    expect(() => fromJSON({ kind: 'describedAs', label: long, item: { kind: 'anyChar' } })).toThrow(/\$\.label/)
    expect(fromJSON({ kind: 'chars', ranges: [[97, 97]], label: 'L'.repeat(LIMITS.label) }).find('a')?.text).toBe('a')
    const r = pattern.charIn('q'.repeat(50_000)).parse('a')
    expect(r.ok ? 0 : r.error.message.length).toBeLessThan(500)
  })

  test('a parse error names a few of what it expected and counts the rest', () => {
    const r = pattern.oneOf(...Array.from({ length: 100 }, (_, i) => `k${i}`)).parse('z')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.expected.length).toBe(100)
    expect(r.error.message).toContain('or 88 more')
    expect(r.error.message.length).toBeLessThan(400)
    // line and column as before, over several line breaks
    const at = pattern.lines(pattern.digits()).parse('1\n22\nx3')
    expect(at.ok ? null : [at.error.line, at.error.column]).toEqual([3, 1])
  })

  test('a refused pattern is refused the same way each time', () => {
    const lost = pattern.oneOrMore(pattern.digit().as('d'))
    const refusal = (): unknown => {
      try {
        lost.find('1')
      } catch (e) {
        return e
      }
    }
    const first = refusal()
    expect(first).toBeInstanceOf(PatternError)
    expect(refusal()).toBe(first)
  })
})

describe('what a replacement adds is charged', () => {
  const steps = (run: (meter: { steps: number }) => unknown): number => {
    const meter = { steps: 0 }
    run(meter)
    return meter.steps
  }
  test('a step a character, and one a piece', () => {
    const p = pattern.digits()
    const input = 'a1 b22 c333'
    const found = steps((meter) => p.findAll(input, { meter }))
    // 'xyz' is read once (3), then each of 3 matches adds one piece of 3 characters (4)
    expect(steps((meter) => p.replaceAll(input, 'xyz', { meter })) - found).toBe(3 + 3 * 4)
    expect(steps((meter) => p.replaceAll(input, () => 'xyz', { meter })) - found).toBe(3 * 4)
    // a capture's text is charged at its length each time it is inserted
    const named = pattern.digits().as('n')
    const foundNamed = steps((meter) => named.findAll(input, { meter }))
    expect(named.replaceAll(input, '<{n}{n}>')).toBe('a<11> b<2222> c<333333>')
    expect(steps((meter) => named.replaceAll(input, '<{n}{n}>', { meter })) - foundNamed).toBe(8 + 3 * (2 + 2 + 2) + 2 * (1 + 2 + 3))
  })
  // 20,000 empty matches and a 10,000-character template: 200M characters, for 20,001 steps.
  test('a long template over many matches meets the budget', () => {
    const p = fromJSON({ kind: 'lineStart' })
    expect(() => p.replaceAll('\n'.repeat(20_000), 'y'.repeat(10_000), { maxSteps: 1_000_000 })).toThrow(PatternBudgetError)
    const meter = { steps: 0 }
    expect(() => p.replaceAll('\n'.repeat(20_000), 'y'.repeat(10_000), { maxSteps: 1_000_000, meter })).toThrow(PatternBudgetError)
    expect(meter.steps).toBeLessThanOrEqual(1_000_000 + 10_001)
  })
  test('a long capture inserted many times meets the budget', () => {
    const p = pattern.anyChars().as('a')
    expect(() => p.replaceAll('x'.repeat(100_000), '{a}'.repeat(5_000))).toThrow(PatternBudgetError)
  })
  test('templates mean what they did', () => {
    const p = pattern.digits().as('n')
    expect(p.replaceAll('a1b22', '[{n}]')).toBe('a[1]b[22]')
    expect(p.replaceAll('a1', '{{{n}}}')).toBe('a{1}')
    expect(p.replaceFirst('a1b22', '#')).toBe('a#b22')
    expect(() => p.replaceAll('a1', '{m}')).toThrow(/captures \{n\}/)
    expect(() => p.replaceAll('a1', '{n')).toThrow(/unclosed/)
    // a template is not read when nothing matched
    expect(p.replaceAll('abc', '{n')).toBe('abc')
  })
})

/**
 * A look-behind's first option, itself beginning with a look-behind, `levels` deep. The options
 * differ in length (one character, or `bb`), which is the case translated option by option.
 */
const nestLook = (levels: number): string => {
  let inner = 'a'
  for (let i = 0; i < levels; i++) inner = `(?<=${inner}|bb)a`
  return inner
}

describe('translating a regex is a front end: linear, and capped', () => {
  const code = (source: string, flags = ''): string => {
    try {
      fromRegex(source, flags)
    } catch (e) {
      return e instanceof RegexRefusal ? e.code : `threw ${(e as Error).name}`
    }
    return 'ok'
  }
  // Each level of a look-behind with options translated its inside twice.
  test('nested look-behind options are translated once', () => {
    const before = counted.translated
    expect(fromRegex(`(?<=${nestLook(LEVELS)}|bb)x`).find('bbx')?.text).toBe('x')
    // a few regex nodes a level, each translated once or twice (2^18 = 262,144 before)
    expect(counted.translated - before).toBeLessThanOrEqual(40 * LEVELS)
    expect(code('(?<=' + '(?:'.repeat(60) + 'a' + '|b)'.repeat(60) + ')x')).toBe('ok')
    expect(fromRegex('(?<=' + '(?:'.repeat(60) + 'a' + '|b)'.repeat(60) + ')x').find('bx')?.text).toBe('x')
  })
  test('a regex past the size or depth the translator reads is refused with a code', () => {
    expect(code('a'.repeat(10_001))).toBe('too-large')
    expect(code('a'.repeat(10_000))).toBe('ok')
    expect(code('(?:'.repeat(LIMITS.depth + 1) + 'a' + ')'.repeat(LIMITS.depth + 1))).toBe('too-large')
    expect(code('\\k'.repeat(5_000))).toBe('ok') // was a scan of the whole source for each \k
    // within the group limit, but the pattern it becomes is deeper than a pattern may be
    expect(code(`(?<=${nestLook(150)}|bb)x`)).toBe('too-large')
  })
  test('a group name a capture cannot have is refused with a code', () => {
    expect(code('(?<__proto__>a)')).toBe('capture-name')
    expect(code('(?<π>a)')).toBe('capture-name')
    expect(code('(?<year>\\d+)')).toBe('ok')
  })
})
