/**
 * Admission, and everything a call does besides matching.
 *
 * The step budget covers the engine. Reading and checking a pattern happens before the engine
 * runs, so no budget covers it: it has to be LINEAR in what it is given, whatever shape that
 * is. And what a call builds besides the match (a replacement's output) has to be charged like
 * any other work. Each row here is a shape that took exponential or quadratic time, switched the
 * budget off, built output for nothing, or is a rule a review found no test held.
 *
 * Nothing is timed. Work is COUNTED (`counted` in nodes.ts) at a size where the old behaviour is
 * thousands of times the bound but still finishes, so a regression fails an assertion instead
 * of hanging the run. No row here uses a shape that would hang if a memo were removed.
 */
import { describe, expect, test } from 'bun:test'
import { pattern, fromJSON, fromRegex, Pattern, PatternError, PatternBudgetError, RegexRefusal, LIMITS, type Node, type Options } from './index'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { children, counted, fixedWidth, metaOf, sizeOf } from './nodes'
import { inRanges, inTable, rangeTable, TABLE_FROM } from './chars'
import { MAX_REGEX_SOURCE } from './regex/parse'
import { admitAll, sequenceOf } from './admit'

/** `wrap` applied `n` times around `inner`. */
const nest = (inner: unknown, n: number, wrap: (x: unknown) => unknown): unknown => {
  for (let i = 0; i < n; i++) inner = wrap(inner)
  return inner
}
const choice = (x: unknown) => ({ kind: 'oneOf', options: [x, { kind: 'anyChar' }] })
const optional = (x: unknown) => ({ kind: 'repeat', item: x, min: 0, max: 1 })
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
const roundTrip = (p: Pattern): Pattern => fromJSON(JSON.parse(JSON.stringify(p.toJSON())))
const refusal = (run: () => unknown): unknown => {
  try {
    run()
  } catch (e) {
    return e
  }
  return null
}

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
    expect(fixedWidth(fromJSON(nest({ kind: 'anyChar' }, LEVELS, choice)).node)).toBe(1)
    expect(fixedWidth(fromJSON({ kind: 'oneOf', options: [{ kind: 'literal', text: 'ab' }, { kind: 'anyChar' }] }).node)).toBe(null)
    expect(fixedWidth(fromJSON({ kind: 'oneOf', options: [{ kind: 'literal', text: 'ab' }, { kind: 'literal', text: 'cd' }] }).node)).toBe(2)
  })

  // The checks walked a pattern as a tree: one used in two places was checked twice, at every level.
  test('a sub-pattern used in many places is read, measured and checked once', () => {
    const twice = (x: unknown) => ({ kind: 'oneOf', options: [x, x] })
    let p = pattern.text('a')
    const building = work(() => {
      for (let i = 0; i < LEVELS; i++) p = pattern.oneOf(p, p)
    })
    expect(building.heights).toBeLessThanOrEqual(2 * LEVELS + 2)
    // four checks, each visiting each of the 19 nodes once
    expect(work(() => p.parse('b', { maxSteps: 100 })).checkVisits).toBeLessThanOrEqual(4 * (LEVELS + 1) + 4)
    const shared = nest({ kind: 'literal', text: 'a' }, LEVELS, twice)
    const reading = work(() => fromJSON(shared))
    expect(reading.nodesRead).toBe(LEVELS + 1)
    expect(reading.heights).toBe(LEVELS + 1)
    const read = fromJSON(shared)
    expect(work(() => read.find('b', { maxSteps: 100 })).checkVisits).toBeLessThanOrEqual(4 * (LEVELS + 1) + 4)
    // one node per object given, not one per place it appears
    const top = read.node as Extract<Node, { kind: 'oneOf' }>
    expect(top.options[0]).toBe(top.options[1])
    // the engine's own work on it is budgeted
    expect(() => read.find('b', { maxSteps: 100 })).toThrow(PatternBudgetError)
  })

  // Each step of an array was read on its own, so one piece in 20,000 steps was read 20,000 times.
  test('steps given as a list are one reading', () => {
    const piece = { kind: 'oneOf', options: Array.from({ length: 50 }, (_, i) => ({ kind: 'literal', text: `k${i}` })) }
    expect(work(() => new Pattern(Array.from({ length: 200 }, () => piece) as Node[])).nodesRead).toBe(51)
    const made = new Pattern([piece, piece] as Node[])
    expect(made.steps[0]).toBe(made.steps[1])
    expect(() => new Pattern([{ kind: 'anyChar' }, { kind: 'nope' }] as unknown as Node[])).toThrow(/\$\[1\]\.kind/)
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
  })

  test('depth is bounded for every pattern, exactly, and a shared piece counts where it is deepest', () => {
    expect(fromJSON(nest({ kind: 'anyChar' }, LIMITS.depth, optional)).find('a')?.text).toBe('a')
    expect(() => fromJSON(nest({ kind: 'anyChar' }, LIMITS.depth + 1, optional))).toThrow(/nested deeper than 200/)
    // a piece 101 levels tall, used directly and again 100 levels down: its last level is 201 down
    const tall = nest({ kind: 'anyChar' }, 100, optional)
    expect(() => fromJSON({ kind: 'sequence', items: [tall, nest(tall, 100, optional)] })).toThrow(/nested deeper than 200/)
    expect(fromJSON({ kind: 'sequence', items: [tall, nest(tall, 99, optional)] }).find('aa')?.text).toBe('aa')
    // the builder used to have no limit: 1,000 deep was a RangeError from the engine
    let p = pattern.anyChar()
    for (let i = 0; i < LIMITS.depth; i++) p = pattern.optional(p)
    expect(p.find('a')?.text).toBe('a')
    expect(() => pattern.optional(p)).toThrow(/nested deeper than 200/)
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

  // The check and the pattern must see the same thing: each value is read once and that copy kept.
  test('an object that answers two reads differently gets no second answer', () => {
    /** An object whose `key` is `first` the first time it is read and `later` after that. */
    const shifting = (base: Record<string, unknown>, key: string, first: unknown, later: unknown) => {
      let reads = 0
      return Object.defineProperty({ ...base }, key, { enumerable: true, get: () => (reads++ === 0 ? first : later) })
    }
    /** A list whose first item is `first` the first time it is read and `later` after that. */
    const shiftingList = (first: unknown, later: unknown, ...rest: unknown[]): unknown[] => {
      let reads = 0
      return new Proxy([first, ...rest], { get: (t, k, s) => (k === '0' ? (reads++ === 0 ? first : later) : Reflect.get(t, k, s)) })
    }
    const bad = { length: -1e9 }
    const any = { kind: 'anyChar' }
    const cases: [string, unknown, unknown][] = [
      ['kind', shifting({}, 'kind', 'anyChar', 'nope'), any],
      ['a string', shifting({ kind: 'literal' }, 'text', 'a', bad), { kind: 'literal', text: 'a' }],
      ['a flag', shifting({ kind: 'literal', text: 'a' }, 'caseless', true, 'yes'), { kind: 'literal', text: 'a', caseless: true }],
      ['a number', shifting({ kind: 'repeat', item: any, max: null }, 'min', 1, -5), { kind: 'repeat', item: any, min: 1, max: null }],
      ['a nullable number', shifting({ kind: 'repeat', item: any, min: 0 }, 'max', 3, -5), { kind: 'repeat', item: any, min: 0, max: 3 }],
      ['an optional number', shifting({ kind: 'separatedBy', item: any, separator: any }, 'min', 2, -5), { kind: 'separatedBy', item: any, separator: any, min: 2 }],
      ['an escape', shifting({ kind: 'quoted', quote: '"' }, 'escape', '\\', bad), { kind: 'quoted', quote: '"', escape: '\\' }],
      ['a node', shifting({ kind: 'until' }, 'item', any, { kind: 'nope' }), { kind: 'until', item: any }],
      ['a list of nodes', { kind: 'oneOf', options: shiftingList(any, { kind: 'nope' }, any) }, { kind: 'oneOf', options: [any, any] }],
      ['a list of ranges', { kind: 'chars', ranges: shiftingList([97, 97], ['x', 'y']) }, { kind: 'chars', ranges: [[97, 97]] }],
      ['a range', { kind: 'chars', ranges: [shiftingList(97, 'x', 99)] }, { kind: 'chars', ranges: [[97, 99]] }],
      ['names', { kind: 'columns', names: shiftingList('a', '__proto__'), widths: [1], separator: null }, { kind: 'columns', names: ['a'], widths: [1], separator: null }],
      ['widths', { kind: 'columns', names: ['a'], widths: shiftingList(1, -5), separator: null }, { kind: 'columns', names: ['a'], widths: [1], separator: null }],
      ['a separator', shifting({ kind: 'columns', names: ['a', 'b'], widths: null }, 'separator', any, { kind: 'nope' }), { kind: 'columns', names: ['a', 'b'], widths: null, separator: any }],
    ]
    for (const [name, given, read] of cases) expect([name, fromJSON(given).toJSON()]).toEqual([name, read as Node])
  })

  // What the builder is handed goes into a pattern unread, so "is a pattern" cannot be imitated.
  test('only a real pattern is taken as one, and it runs the node it was made with', () => {
    const bad = { kind: 'literal', text: { length: -10 } } as unknown as Node
    const lookalike = Object.create(Pattern.prototype, { steps: { value: [bad] }, node: { value: bad } }) as Pattern
    expect(() => pattern.oneOf(lookalike, 'a')).toThrow(/expected a pattern or a string/)
    class Overriding extends Pattern {
      override get node(): Node {
        return bad
      }
    }
    const real = new Overriding({ kind: 'anyChar' })
    expect(pattern.oneOf(real, 'a').toJSON()).toEqual({ kind: 'oneOf', options: [{ kind: 'anyChar' }, { kind: 'literal', text: 'a' }] })
    // every operation of its own runs the node it was made with
    expect(real.toJSON()).toEqual({ kind: 'anyChar' })
    expect(real.parse('a').ok).toBe(true)
    expect(real.matches('a')).toBe(true)
    expect(real.find('a')?.text).toBe('a')
    expect(real.findAll('ab').length).toBe(2)
    expect(real.replaceAll('ab', '#')).toBe('##')
    expect(real.split('ab')).toEqual(['', '', ''])
    expect(real.describe()).toBe(pattern.anyChar().describe())
    expect(real.toCode()).toBe(pattern.anyChar().toCode())
    expect(real.describedAs('x').toJSON()).toEqual({ kind: 'describedAs', label: 'x', item: { kind: 'anyChar' } })
    // and the first-use checks read it too: a lost capture is still refused
    const lost = new Overriding({ kind: 'repeat', item: { kind: 'capture', name: 'd', item: { kind: 'anyChar' } }, min: 1, max: null })
    expect(() => lost.find('1')).toThrow(/inside a repetition/)
  })

  // A limit only at the door would refuse what the builder had made: a stored pattern that will not load.
  test('whatever the builder makes reads back from its own JSON', () => {
    const spec = 'q'.repeat(500)
    const d = 'a'.repeat(LIMITS.delimiter)
    let deep = pattern.anyChar()
    for (let i = 0; i < LIMITS.depth; i++) deep = pattern.optional(deep)
    const made: [string, Pattern][] = [
      ['a long set', pattern.charIn(spec)],
      ['a long set, plural', pattern.charsIn(spec)],
      ['a long negated set', pattern.charNotIn(spec)],
      ['a long label', pattern.digits().describedAs('L'.repeat(500))],
      ['a long literal', pattern.text('z'.repeat(5_000))],
      ['delimiters at the limit', pattern.quoted(d, { escape: d }).balanced(d, ')', { quotes: '"\'`~^|!?', escape: d })],
      ['a name at the limit', pattern.digits().as('n'.repeat(LIMITS.name))],
      ['depth at the limit', deep],
    ]
    for (const [name, p] of made) {
      expect([name, roundTrip(p).toJSON()]).toEqual([name, p.toJSON()])
      expect([name, new Pattern(JSON.parse(JSON.stringify(p.toJSON()))).toJSON()]).toEqual([name, p.toJSON()])
    }
  })

  test('a long label or literal is cut in a message, and only there', () => {
    const r = pattern.charIn('q'.repeat(50_000)).parse('a')
    expect(r.ok ? [] : r.error.expected.map((e) => e.length)).toEqual([301])
    expect(r.ok ? 0 : r.error.message.length).toBeLessThan(500)
    const labelled = pattern.digits().describedAs('L'.repeat(5_000)).parse('a')
    expect(labelled.ok ? [] : labelled.error.expected.map((e) => e.length)).toEqual([301])
    expect(pattern.digits().describedAs('L'.repeat(5_000)).describe()).toContain('L'.repeat(5_000))
  })

  test('a parse error names a few of what it expected, counts the rest, and says where', () => {
    const r = pattern.oneOf(...Array.from({ length: 100 }, (_, i) => `k${i}`)).parse('z')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.expected.length).toBe(100)
    expect(r.error.message).toContain('or 88 more')
    expect(r.error.message.length).toBeLessThan(400)
    const where = (p: Pattern, input: string) => {
      const out = p.parse(input)
      return out.ok ? null : [out.error.at, out.error.line, out.error.column]
    }
    expect(where(pattern.lines(pattern.digits()), '1\n22\nx3')).toEqual([5, 3, 1])
    // a failure AT a line break is still on the line the break ends
    expect(where(pattern.text('a').text('b'), 'a\nb')).toEqual([1, 1, 2])
    expect(where(pattern.text('a\n').text('b'), 'a\nc')).toEqual([2, 2, 1])
    expect(where(pattern.digits(), 'x')).toEqual([0, 1, 1])
  })

  test('a refused pattern is refused the same way each time', () => {
    const lost = pattern.oneOrMore(pattern.digit().as('d'))
    const first = refusal(() => lost.find('1'))
    expect(first).toBeInstanceOf(PatternError)
    expect(refusal(() => lost.find('1'))).toBe(first)
  })

  // There was a second way in, for nodes the library made itself, open while it built one. A
  // caller's code that ran in that moment (a getter, a proxy trap) could have its own node taken
  // unread. Now the builder's nodes go through the same door as anyone's.
  test('the library seals without reading only what is written in its own source', () => {
    const src = import.meta.dir
    const files = [...readdirSync(src).map((f) => join(src, f)), ...readdirSync(join(src, 'regex')).map((f) => join(src, 'regex', f))].filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    const sites = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => /\b(adopt|seal|sequenceOf)(<Node>)?\(/.test(line) && !/^\s*(\/\/|\*|export function (adopt|sequenceOf)|function seal)/.test(line))
        .map((line) => `${f.slice(src.length + 1)}: ${line.trim().slice(0, 60)}`)
    )
    expect(sites.sort()).toEqual([
      // what `admit` has just read and checked
      'admit.ts: const made = seal(read(x as Record<string, unknown>, at, dep',
      // `adopt` itself: a node's children, then the node
      'admit.ts: for (const child of children(node)) adopt(child)',
      'admit.ts: return seal(node)',
      // the steps `admit` returned, as one sequence
      "admit.ts: return seal<Node>({ kind: 'sequence', items })",
      'pattern.ts: list.length === 0 ? null : list.length === 1 ? list[0]! : se',
      // constants: every value is a literal in the source
      "pattern.ts: adopt({ kind: 'chars', ranges: normalize(ranges), label, plu",
      "pattern.ts: anyChar: adopt<Node>({ kind: 'anyChar' }),",
      'pattern.ts: export const REST_OF_LINE: Node = adopt<Node>({',
      'pattern.ts: export const WORD_BOUNDARY: Node = adopt<Node>({',
      'pattern.ts: lineBreak: adopt<Node>({',
    ].sort())
  })

  // A step this library sealed is taken without being re-read. Nothing a caller can hold is
  // sealed and over a limit (the door refuses before it returns one), so this cannot be reached
  // from outside; it is the door's own backstop, tried here from inside.
  test('a sealed step is still held to the limits when it is taken as a step', () => {
    const optional = (x: unknown) => ({ kind: 'repeat', min: 0, max: 1, item: x })
    const tall = fromJSON(nest({ kind: 'anyChar' }, LIMITS.depth, optional)).node
    expect(admitAll([tall])).toEqual([tall])
    const tooTall = sequenceOf([tall, tall])
    expect(() => admitAll([tooTall])).toThrow(/nested deeper than 200/)
    let half = pattern.text('a')
    for (let i = 0; i < 18; i++) half = pattern.oneOf(half, half)
    const tooBig = sequenceOf([half.node, half.node])
    expect(() => admitAll([tooBig])).toThrow(/more than 1000000 nodes/)
    expect(admitAll([half.node, half.node])).toEqual([half.node, half.node])
  })

  test('a caller’s code that runs during a builder call cannot have a node taken unread', () => {
    const forged = { kind: 'literal', text: { length: -10 } } as unknown as Node
    const tried: unknown[] = []
    const attempt = () => tried.push(refusal(() => new Pattern(forged)))
    // a getter on the options, and every trap of a proxy standing in for a value
    const traps = new Proxy({}, { get: (_t, trap) => (...args: unknown[]) => (attempt(), (Reflect as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[trap]!(...args)) })
    const sly = () => new Proxy(['a', 'b'], traps as ProxyHandler<string[]>)
    const options = { get escape() { attempt(); return '\\' }, get quotes() { attempt(); return '"' }, get separatedBy() { attempt(); return ',' } }
    pattern.quoted('"', options)
    pattern.balanced('(', ')', options)
    pattern.columns(sly(), options)
    expect(refusal(() => pattern.quoted('"', { escape: sly() as unknown as string }))).toBeInstanceOf(PatternError)
    expect(refusal(() => pattern.balanced('(', ')', { quotes: sly() as unknown as string }))).toBeInstanceOf(PatternError)
    expect(tried.length).toBeGreaterThan(8)
    for (const t of tried) expect(t).toBeInstanceOf(PatternError)
  })

  // JSON is the judge here, not the validator: no NaN, Infinity, undefined or object in a node.
  test('whatever a builder method is given, what it returns survives JSON and reads back the same', () => {
    const odd: unknown[] = [{ length: 3 }, { length: -10 }, ['a'], [['a', 'b']], 7, -1, 1.5, Infinity, NaN, null, undefined, '', 'a', '__proto__', { toString: () => 'x' }, () => 'x', { name: 'a', width: { valueOf: () => 2 } }, 'x'.repeat(1_000)]
    const methods = Object.getOwnPropertyNames(Pattern.prototype).filter((name) => name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(Pattern.prototype, name)!.value === 'function')
    expect(methods.length).toBeGreaterThan(50)
    let returned = 0
    for (const base of [pattern, pattern.digits()])
      for (const name of methods)
        for (const a of odd)
          for (const b of [undefined, ...odd.slice(0, 8)]) {
            let out: unknown
            try {
              out = (base as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(a, b)
            } catch {
              continue
            }
            if (!(out instanceof Pattern) || out.steps.length === 0) continue
            returned++
            const json = JSON.parse(JSON.stringify(out))
            expect(fromJSON(json).toJSON()).toEqual(out.toJSON())
          }
    expect(returned).toBeGreaterThan(500)
  })

  test('a pattern’s nodes and the lists in them are frozen, however it was made', () => {
    const frozen = (node: Node): boolean =>
      Object.isFrozen(node) && Object.values(node).every((v) => !Array.isArray(v) || (Object.isFrozen(v) && v.every((x) => !Array.isArray(x) || Object.isFrozen(x)))) && children(node).every(frozen)
    const made = pattern.oneOf('a', pattern.charIn('a-z0-9').as('c')).columns(['a', 'b'], { separatedBy: ',' })
    expect(frozen(made.node)).toBe(true)
    expect(frozen(roundTrip(made).node)).toBe(true)
    expect(frozen(fromRegex(/(?<y>\d{4})-[a-f]+/).node)).toBe(true)
    expect(frozen(new Pattern({ kind: 'chars', ranges: [[97, 99]] }).node)).toBe(true)
  })

  test('a delimited row’s separator is reached by the checks, and each column is a step', () => {
    const skip = pattern.columns(['a', 'b'], { separatedBy: pattern.startAt(',') })
    expect(() => skip.find('1,2')).toThrow(/only a pattern's first step/)
    const delimited = pattern.columns(['a', 'b', 'c'], { separatedBy: ',' })
    expect(children(delimited.node).length).toBe(1)
    expect(delimited.parse('1,2,3').steps).toBe(19) // 16 in 0.1.0: a step a column
  })
})

describe('a pattern written out is bounded, and what is known about a node is kept on it', () => {
  // A piece used twice is one node in the pattern and two in its description or its JSON. Each
  // level of oneOf(p, p) doubles that: 40 levels could not be described, saved or read back.
  test('the written-out size is limited where the pattern is made', () => {
    let p = pattern.text('a')
    for (let i = 0; i < 18; i++) p = pattern.oneOf(p, p)
    expect(sizeOf(p.node)).toBe(2 ** 19 - 1)
    expect(roundTrip(p).toJSON()).toEqual(p.toJSON())
    expect(() => pattern.oneOf(p, p).oneOf(p, p)).toThrow(/more than 1000000 nodes/)
    // several steps are one sequence: counted together
    const half = pattern.oneOf(p, pattern.text('b'))
    expect(sizeOf(half.node)).toBe(2 ** 19 + 1)
    expect(() => new Pattern([half.node, half.node])).toThrow(/written out is at most 1000000 nodes, and this one is 1048579/)
    const twice = (x: unknown) => ({ kind: 'oneOf', options: [x, x] })
    expect(() => fromJSON(nest({ kind: 'literal', text: 'a' }, 20, twice))).toThrow(/\$: written out, this pattern is more than 1000000 nodes/)
    expect(() => new Pattern(nest({ kind: 'literal', text: 'a' }, 20, twice) as Node)).toThrow(/more than 1000000 nodes/)
    // and reading stops there: it does not read ten million objects to refuse them
    const many = { kind: 'sequence', items: Array.from({ length: LIMITS.size + 5 }, () => ({ kind: 'anyChar' })) }
    const reading = work(() => expect(() => fromJSON(many)).toThrow(/more than 1000000 nodes/))
    expect(reading.nodesRead).toBeLessThanOrEqual(LIMITS.size)
  })

  // The engine described a missing separator in full, each time a new column failed: with a
  // separator that reuses a piece at 25 levels, 11 steps took 5 GB.
  test('a message describes a small piece and only names a large one', () => {
    let q = pattern.text('a')
    for (let i = 0; i < 16; i++) q = pattern.oneOf(q, q)
    const wide = pattern.columns(['a', 'b'], { separatedBy: pattern.text(',').group(q) }).parse('x')
    expect(wide.ok ? [] : wide.error.expected).toEqual(['","', 'sequence before b'])
    const small = pattern.columns(['a', 'b'], { separatedBy: pattern.text(',').whitespace(0, Infinity) }).parse('x')
    expect(small.ok ? [] : small.error.expected).toEqual(['","', `${pattern.text(',').whitespace(0, Infinity).describe()} before b`])
    // the builder's refusal of a look-behind that varies, too
    const varies = pattern.oneOf(q, pattern.digits())
    expect(() => pattern.ifPrecededBy(varies)).toThrow(/and oneOf varies/)
    expect(() => pattern.ifPrecededBy(pattern.digits())).toThrow(/and one or more digits varies|and digits varies|varies/)
  })

  // The records were in tables keyed by node. V8's weak tables slow sharply past a few million
  // keys, and the tables were the whole process's: a hundred large patterns slowed every later one.
  test('the library keeps no weak table', () => {
    const src = join(import.meta.dir)
    const files = [...readdirSync(src).map((f) => join(src, f)), ...readdirSync(join(src, 'regex')).map((f) => join(src, 'regex', f))].filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThan(10)
    const tables = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => /\bnew\s+Weak(Map|Set|Ref)\b/.test(line))
        .map((line) => `${f.slice(src.length + 1)}: ${line.trim()}`)
    )
    expect(tables).toEqual([])
  })

  // Then the record was a property under a symbol, which reflection hands to anyone holding a
  // node: a caller could mark its own object as checked, or change what the library believed
  // about a real node (its width, its size, its table). Now it is a private field.
  test('nothing a caller can reach says a node was checked, or what was worked out about it', () => {
    const every = (node: Node, seen = new Set<Node>()): Node[] => (seen.has(node) ? [] : (seen.add(node), [node, ...children(node).flatMap((c) => every(c, seen))]))
    const p = pattern.wordBoundary().digits().as('n').charIn('acegikmoqsuwy02468ACEGIKMOQSUWY~').columns(['a', 'b'], { separatedBy: ',' }).ifPrecededBy('x')
    p.find('x12')
    const nodes = every(p.node)
    expect(nodes.length).toBeGreaterThan(12)
    for (const node of nodes) {
      const keys = Reflect.ownKeys(node)
      expect(keys.every((k) => typeof k === 'string')).toBe(true)
      expect(keys).toEqual(Object.keys(node))
      for (const k of keys) expect(typeof (node as unknown as Record<string, unknown>)[k as string] === 'function').toBe(false)
    }
    expect(Reflect.ownKeys(p)).toEqual(['steps'])
    const real = pattern.digits().as('n').node
    expect(JSON.parse(JSON.stringify(real))).toEqual(real)
    // a real node is taken as it is; anything else, however like one, is read
    expect(work(() => new Pattern(real)).nodesRead).toBe(0)
    const askedFor: PropertyKey[] = []
    const through = new Proxy(real, { get: (t, k, r) => (askedFor.push(k), Reflect.get(t, k, r)), has: (t, k) => (askedFor.push(k), Reflect.has(t, k)), getOwnPropertyDescriptor: (t, k) => (askedFor.push(k), Reflect.getOwnPropertyDescriptor(t, k)) })
    expect(work(() => expect(new Pattern(through).toJSON()).toEqual(real)).nodesRead).toBeGreaterThan(0)
    expect(askedFor.every((k) => typeof k === 'string')).toBe(true) // the library asks a caller's object for no key of its own
    const heir = Object.create(real) as Node // its fields are its prototype's: read like any object, not taken as the node
    expect(work(() => expect(new Pattern(heir).toJSON()).toEqual(real)).nodesRead).toBeGreaterThan(0)
    // an unread node cannot be passed off as checked: every way of dressing it is read, and refused
    const forged = (): Record<string | symbol, unknown> => ({ kind: 'literal', text: { length: -10 } })
    const dressed = [
      forged(),
      Object.assign(forged(), { sealed: true, height: 1, size: 1 }),
      Object.setPrototypeOf(forged(), real),
      new Proxy(forged(), { has: () => true, get: (t, k, r) => (typeof k === 'symbol' ? { self: t, sealed: true, height: 1, size: 1 } : Reflect.get(t, k, r)) }),
    ]
    for (const symbol of Object.getOwnPropertySymbols(real)) dressed.push(Object.assign(forged(), { [symbol]: (real as unknown as Record<symbol, unknown>)[symbol] }))
    for (const d of dressed) {
      expect(() => new Pattern(d as unknown as Node)).toThrow(/\$\.text/)
      expect(() => fromJSON({ kind: 'sequence', items: [d, { kind: 'anyChar' }] })).toThrow(/\$\.items\[0\]\.text/)
    }
  })

  test('a list is read in one pass, and a bad item stops it', () => {
    let reads = 0
    const hollow = new Proxy(new Array(1000), { get: (t, k, r) => (typeof k === 'string' && /^\d+$/.test(k) && reads++, Reflect.get(t, k, r)) })
    expect(() => fromJSON({ kind: 'sequence', items: hollow })).toThrow(/\$\.items\[0\]/)
    expect(reads).toBe(1)
    reads = 0
    expect(() => fromJSON({ kind: 'columns', names: hollow, widths: [1], separator: null })).toThrow(/\$\.names/)
    expect(reads).toBe(1)
    reads = 0
    expect(() => fromJSON({ kind: 'chars', ranges: hollow })).toThrow(/\$\.ranges\[0\]/)
    expect(reads).toBe(1)
    // and the steps given to `new Pattern`
    reads = 0
    expect(() => new Pattern(hollow as unknown as Node[])).toThrow(/\$\[0\]/)
    expect(reads).toBe(1)
  })

  // What the builder is given goes into a node unread by `admit`, so it is read once there too.
  test('the builder reads each option once', () => {
    const shifting = (key: string, first: unknown, later: unknown) => {
      let reads = 0
      return Object.defineProperty({}, key, { enumerable: true, get: () => (reads++ === 0 ? first : later) })
    }
    const long = 'x'.repeat(1_000)
    expect(pattern.quoted('"', shifting('escape', '\\', long)).toJSON()).toEqual({ kind: 'quoted', quote: '"', escape: '\\' })
    expect(pattern.balanced('(', ')', shifting('escape', '\\', long)).toJSON()).toMatchObject({ escape: '\\' })
    expect(pattern.balanced('(', ')', shifting('quotes', '"', long)).toJSON()).toMatchObject({ quotes: '"', escape: '\\' })
    // the names are looked at to tell the two forms apart, then copied, and the COPY is checked and kept
    let nameReads = 0
    const names = new Proxy(['a', 'b'], { get: (t, k, r) => (k === '0' ? (nameReads++ < 2 ? 'a' : '__proto__') : Reflect.get(t, k, r)) })
    expect((pattern.columns(names, { separatedBy: ',' }).toJSON() as Extract<Node, { kind: 'columns' }>).names).toEqual(['a', 'b'])
    expect(nameReads).toBe(2)
    // and a delimiter is a string, whatever has a length
    for (const bad of [{ length: 1 }, ['"'], 7, null])
      expect(() => pattern.quoted(bad as unknown as string)).toThrow(PatternError)
    expect(() => pattern.balanced({ length: 1 } as unknown as string, ')')).toThrow(PatternError)
  })
})

describe('a long character class is searched as one table', () => {
  // A search through 200,000 [from, to] pairs was 850 ns a character on Bun: two references a
  // probe. The table is the same search over one block of numbers, and must answer the same.
  const random = (seed: number) => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 4294967296)
  test('the table answers as the list does', () => {
    const rand = random(7)
    let asked = 0
    for (let round = 0; round < 300; round++) {
      const ranges: [number, number][] = []
      let at = Math.floor(rand() * 5)
      for (let n = 1 + Math.floor(rand() * 200); n > 0; n--) {
        const to = at + Math.floor(rand() * 4)
        ranges.push([at, to])
        at = to + 2 + Math.floor(rand() * 6)
      }
      const table = rangeTable(ranges)
      expect(table.length).toBe(ranges.length * 2)
      for (let cp = 0; cp <= at + 3; cp++) {
        asked++
        if (inTable(table, cp) !== inRanges(ranges, cp)) throw new Error(`differs at ${cp} in ${JSON.stringify(ranges)}`)
      }
    }
    expect(asked).toBeGreaterThan(100_000)
    expect(inTable(rangeTable([[0x10ffff, 0x10ffff]]), 0x10ffff)).toBe(true)
  })

  test('a class of sixteen ranges or more has its table from the moment it is read, and matches the same characters', () => {
    for (const count of [TABLE_FROM - 1, TABLE_FROM, 500]) {
      const ranges = Array.from({ length: count }, (_, i): [number, number] => [0x100 + i * 5, 0x100 + i * 5 + (i % 3)])
      for (const negated of [false, true]) {
        const p = fromJSON({ kind: 'chars', ranges, ...(negated ? { negated } : {}) })
        expect(metaOf(p.node).table !== undefined).toBe(count >= TABLE_FROM)
        for (let cp = 0xf0; cp < 0x100 + count * 5 + 10; cp++) {
          const inside = ranges.some(([a, b]) => a <= cp && cp <= b)
          if (p.matches(String.fromCodePoint(cp)) !== (inside !== negated)) throw new Error(`U+${cp.toString(16)} with ${count} ranges, negated ${negated}`)
        }
      }
    }
    // the builder's classes and the library's own too
    const letters = pattern.charIn('acegikmoqsuwy02468ACEGIKMOQSUWY~')
    expect((letters.node as Extract<Node, { kind: 'chars' }>).ranges.length).toBeGreaterThanOrEqual(TABLE_FROM)
    expect(metaOf(letters.node).table).toBeInstanceOf(Uint32Array)
    expect([letters.matches('~'), letters.matches('b'), letters.matches('q'), letters.matches('3')]).toEqual([true, false, true, false])
  })
})

describe('a piece used in two places is checked for each place', () => {
  // The checks remember a node, so what they remember must be per place it can be used. Each
  // pair is run in both orders, on fresh pieces: the answer must not depend on which came first.
  const thrown = (run: () => unknown): string => {
    const e = refusal(run)
    return e === null ? 'ok' : String((e as Error).message)
  }
  const inBothOrders = (pieces: () => [() => unknown, RegExp | null, () => unknown, RegExp | null]) => {
    for (const flip of [false, true]) {
      const [a, aRefused, b, bRefused] = pieces()
      const runs: [() => unknown, RegExp | null][] = flip ? [[b, bRefused], [a, aRefused]] : [[a, aRefused], [b, bRefused]]
      for (const [run, refused] of runs) {
        const said = thrown(run)
        if (refused) expect(said).toMatch(refused)
        else expect(said).toBe('ok')
      }
    }
  }
  test('a capture: collected in a captured list, lost in a bare one', () => {
    inBothOrders(() => {
      const d = pattern.digit().as('d')
      return [() => pattern.oneOrMore(d).as('list').find('12'), null, () => pattern.oneOrMore(d).find('12'), /inside a repetition/]
    })
  })
  test('a capture: kept in a sequence, nothing to capture in a look-ahead', () => {
    inBothOrders(() => {
      const d = pattern.digit().as('d')
      return [() => pattern.group(d).letter().find('1a'), null, () => pattern.ifFollowedBy(d).digit().find('1'), /nothing to capture/]
    })
  })
  test('a name: once is fine, twice in one sequence is not, however often it was checked', () => {
    const d = pattern.digit().as('d')
    expect(d.find('1')?.captures).toEqual({ d: '1' })
    expect(() => pattern.group(d).group(d).find('12')).toThrow(/appears twice/)
    expect(() => pattern.group(d).group(d).find('12')).toThrow(/appears twice/)
    expect(pattern.oneOf(d, pattern.letter().as('d')).find('a')?.captures).toEqual({ d: 'a' })
  })
  test('a skip: fine first, refused later', () => {
    inBothOrders(() => {
      const skip = pattern.startAfter(',')
      return [() => pattern.group(skip).digit().find('a,1'), null, () => pattern.digit().group(skip).find('1,'), /only a pattern's first step/]
    })
  })
})

describe('captures mean what they did', () => {
  // The engine adds a capture to its item's captures in place. These pin what a copy made obvious.
  test('a capture keeps the captures inside it', () => {
    const r = pattern.repeat(pattern.digit().as('d'), 1).as('list').parse('1')
    expect(r.ok && [r.captures, r.texts]).toEqual([{ d: '1', list: '1' }, { d: '1', list: '1' }])
  })
  test('captures are in the order they are written', () => {
    const r = pattern.group(pattern.digit().as('d').letter().as('l')).as('both').digit().as('last').parse('1a2')
    expect(r.ok && [Object.keys(r.captures), Object.keys(r.texts)]).toEqual([
      ['d', 'l', 'both', 'last'],
      ['d', 'l', 'both', 'last'],
    ])
  })
  test('a capture’s text begins where its match does, after a skip', () => {
    const m = pattern.group(pattern.startAfter('$').number()).as('whole').find('a $3.50')
    expect(m && [m.texts.whole, m.captures.whole, m.text]).toEqual(['3.50', 3.5, '3.50'])
  })
  test('a failed option leaves nothing behind', () => {
    const p = pattern.oneOf(pattern.digit().as('a').letter().as('b').text('!'), pattern.digit().as('c'))
    expect(p.find('1a?')?.captures).toEqual({ c: '1' })
    const twice = [p.find('1a?'), p.find('1a?')]
    expect(twice[0]?.captures).not.toBe(twice[1]?.captures)
  })
})

describe('what a replacement adds is charged', () => {
  const steps = (run: (meter: { steps: number }) => unknown): number => {
    const meter = { steps: 0 }
    run(meter)
    return meter.steps
  }
  test('a step a character and one a piece, and the template read once', () => {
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
  test('a long template over many matches meets the budget, and the meter says so', () => {
    const p = fromJSON({ kind: 'lineStart' })
    const meter = { steps: 0 }
    expect(() => p.replaceAll('\n'.repeat(20_000), 'y'.repeat(10_000), { maxSteps: 1_000_000, meter })).toThrow(PatternBudgetError)
    expect(meter.steps).toBeGreaterThan(1_000_000)
    expect(meter.steps).toBeLessThanOrEqual(1_000_000 + 10_001)
    const first = { steps: 0 }
    expect(() => p.replaceFirst('\n', 'y'.repeat(10_000), { maxSteps: 100, meter: first })).toThrow(PatternBudgetError)
    expect(first.steps).toBeGreaterThan(100)
  })
  test('a long capture inserted many times meets the budget', () => {
    const p = pattern.anyChars().as('a')
    expect(() => p.replaceAll('x'.repeat(100_000), '{a}'.repeat(5_000))).toThrow(PatternBudgetError)
  })
  test('a meter that cannot be added to is refused before a replacement runs', () => {
    for (const run of [(o: Options) => pattern.digits().replaceAll('a1', '#', o), (o: Options) => pattern.digits().replaceFirst('a1', '#', o)])
      expect(() => run({ meter: Object.freeze({ steps: 0 }) })).toThrow(/meter/)
  })
  // Its length is charged, so anything else with a "length" ran the count backwards.
  test('a replacement is a string or a function', () => {
    for (const bad of [{ length: -1_000_000 }, { length: 'x' }, ['#'], 7, null, undefined]) {
      const meter = { steps: 0 }
      for (const run of [() => pattern.digit().replaceAll('a1b2', bad as unknown as string, { meter }), () => pattern.digit().replaceFirst('a1b2', bad as unknown as string, { meter })])
        expect(run).toThrow(/the replacement is a template \(a string\) or a function/)
      expect(meter.steps).toBe(0)
    }
  })
  // A literal is charged whole before it is compared, so the count can pass the budget by its length.
  test('the count can pass the budget by one literal, never by more', () => {
    const meter = { steps: 0 }
    const e = refusal(() => pattern.text('x'.repeat(1_000)).find('y', { maxSteps: 10, meter })) as PatternBudgetError
    expect(e).toBeInstanceOf(PatternBudgetError)
    expect([e.steps, meter.steps]).toEqual([1_001, 1_001])
  })
  test('templates and functions mean what they did', () => {
    const p = pattern.digits().as('n')
    expect(p.replaceAll('a1b22', '[{n}]')).toBe('a[1]b[22]')
    expect(p.replaceAll('a1', '{{{n}}}')).toBe('a{1}')
    expect(p.replaceFirst('a1b22', '#')).toBe('a#b22')
    expect(() => p.replaceAll('a1', '{m}')).toThrow(/captures \{n\}/)
    expect(() => p.replaceAll('a1', '{n')).toThrow(/unclosed/)
    // read left to right: a wrong name before an unclosed brace is what is reported
    expect(() => p.replaceAll('a1', '{m}{n')).toThrow(/captures \{n\}/)
    expect(() => p.replaceAll('a1', 'x{n}{')).toThrow(/unclosed/)
    // a template is not read when nothing matched
    expect(p.replaceAll('abc', '{n')).toBe('abc')
    // a function's result joins the output as string addition joins it
    const both = { valueOf: () => 'V', toString: () => 'S' } as unknown as string
    expect(p.replaceAll('a1', () => both)).toBe('aV')
    expect(p.replaceAll('a1', () => 7 as unknown as string)).toBe('a7')
    // replaceFirst starts where find would
    expect(p.replaceFirst('a1 b2 c3', '#', { from: 3 } as Options)).toBe('a1 b# c3')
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
  })
  test('a regex past the size or depth the translator reads is refused with a code', () => {
    expect(code('a'.repeat(100_001))).toBe('too-large')
    expect(code('a'.repeat(100_000))).toBe('ok')
    // a word list of 3,000 alternatives is an ordinary regex
    expect(code(Array.from({ length: 3_000 }, (_, i) => `w${i}`).join('|'))).toBe('ok')
    expect(code('(?:'.repeat(LIMITS.depth + 1) + 'a' + ')'.repeat(LIMITS.depth + 1))).toBe('too-large')
    expect(code('(?:'.repeat(LIMITS.depth) + 'a' + ')'.repeat(LIMITS.depth))).toBe('ok')
    // depth is nesting, not how many groups there are
    expect(code('(?:a)'.repeat(300))).toBe('ok')
    expect(code('\\k'.repeat(5_000))).toBe('ok')
    // within the group limit, but the pattern it becomes is deeper than a pattern may be
    expect(code(`(?<=${nestLook(150)}|bb)x`)).toBe('too-large')
  })
  // The size limit bounds what is read; a short regex could still ask for seconds of work.
  test('the work of translating is counted, and the same set is checked once', () => {
    // 476 times the same 196,608-character set under iu was 5 seconds: every character, every time
    expect(code('[\\u{20000}-\\u{4FFFF}]'.repeat(476), 'iu')).toBe('ok')
    // different sets of that size add up, and past the limit the regex is refused
    const sets = Array.from({ length: 30 }, (_, i) => `[\\u{${(0x20000 + i).toString(16)}}-\\u{4FFFF}]`).join('')
    expect(code(sets, 'iu')).toBe('too-large')
    // options are compared in one sweep (every pair was a second for 5,000 options)
    const words = Array.from({ length: 5_000 }, (_, i) => String.fromCodePoint(0x4e00 + i) + 'x')
    expect(code(`(?:${words.join('|')})z`)).toBe('ok')
    // and the refusal still names the first two options that collide
    const said = refusal(() => fromRegex('(?:ab|cd|ae|cf)x')) as RegexRefusal
    expect([said.code, /options (\d+) and (\d+)/.exec(said.message)?.slice(1)]).toEqual(['alternation-backtracks', ['1', '3']])
    // the FIRST later option that collides, when several do
    const first = refusal(() => fromRegex('(?:ab|ac|ad|ae)x')) as RegexRefusal
    expect(/options (\d+) and (\d+)/.exec(first.message)?.slice(1)).toEqual(['1', '2'])
    const second = refusal(() => fromRegex('(?:ab|cd|ce|cf|ag)x')) as RegexRefusal
    expect(/options (\d+) and (\d+)/.exec(second.message)?.slice(1)).toEqual(['1', '5'])
    // an option that can start two ways collides with the earlier of the two it meets
    const two = refusal(() => fromRegex('(?:[ac]x|cy|az)w')) as RegexRefusal
    expect(/options (\d+) and (\d+)/.exec(two.message)?.slice(1)).toEqual(['1', '2'])
    // a count no pattern can hold
    expect(code(`a{${'9'.repeat(40)}}`)).toBe('too-large')
    expect(fromRegex('a{3}').find('aaaa')?.text).toBe('aaa')
  })
  // fromRegex has no refusal for the written-out size because it cannot get there. If the
  // source limit is raised, or a construct comes to make more nodes, this row says so.
  test('the longest regex allowed, of its densest construct, is under the size limit', () => {
    const densest = fromRegex('\\b'.repeat(MAX_REGEX_SOURCE / 2))
    expect(sizeOf(densest.node)).toBe(6 * MAX_REGEX_SOURCE + 1)
    expect(sizeOf(densest.node)).toBeLessThan(LIMITS.size)
    const perCharacter = (source: string, flags: string) => (sizeOf(fromRegex(source + source + 'x', flags).node) - sizeOf(fromRegex(source + 'x', flags).node)) / source.length
    for (const flags of ['', 'm', 's', 'i', 'u', 'ms', 'iu'])
      for (const atom of ['^', '$', '.', '\\b', '\\B', '\\d', '\\W', '\\s', 'a', '[a]', '[^a]', '\\n', 'a?', 'a*', 'a|b', '(?:a)', '(?=a)', '(?!a)', '(?<=a)', '(?<!a)']) {
        let n: number
        try {
          n = perCharacter(atom, flags)
        } catch (e) {
          if (!(e instanceof RegexRefusal)) throw e
          continue
        }
        if (n > 6) throw new Error(`/${atom}/${flags} makes ${n} nodes a character`)
      }
  })
  test('a group name a capture cannot have is refused with a code, however the group is translated', () => {
    const long = 'n'.repeat(LIMITS.name + 1)
    for (const name of ['__proto__', 'π', long]) {
      expect([name.slice(0, 12), code(`(?<${name}>a)`)]).toEqual([name.slice(0, 12), 'capture-name'])
      // a lazy group is translated by another path
      expect([name.slice(0, 12), code(`(?<${name}>a*?)b`)]).toEqual([name.slice(0, 12), 'capture-name'])
      expect([name.slice(0, 12), code(`(?<${name}>\\w*?)`)]).toEqual([name.slice(0, 12), 'capture-name'])
    }
    expect(code('(?<year>\\d+)')).toBe('ok')
    expect(fromRegex('(?<word>\\w*?)-').find('ab-')?.captures).toEqual({ word: 'ab' })
  })
})
