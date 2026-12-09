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
import ts from 'typescript'
import { join } from 'path'
import { children, counted, fixedWidth, metaOf, sizeOf, textOf } from './nodes'
import { quote, toCode } from './code'
import { NOUNS, REST_OF_LINE, WORD_BOUNDARY } from './pattern'
import { inRanges, inTable, intersect, meet, normalize, rangeTable, TABLE_FROM, union } from './chars'
import { MAX_REGEX_SOURCE, MAX_TRANSLATION_WORK, budget } from './regex/parse'
import { cross, firstOverlaps, kept, unite } from './regex/translate'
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
    // the first-use checks, each visiting each of the 19 nodes once (the skip check once more for a first piece)
    expect(work(() => p.parse('b', { maxSteps: 100 })).checkVisits).toBeLessThanOrEqual(3 * (LEVELS + 1))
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
    const million = pattern.text('x'.repeat(1_000_000)).node
    const tooMuchText = sequenceOf(Array.from({ length: 17 }, () => million))
    expect(() => admitAll([tooMuchText])).toThrow(/more than 16000000 characters of text/)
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
    expect(() => pattern.ifPrecededBy(pattern.digits())).toThrow(/must always match the same number of characters, and one or more digits varies\. Give the count/)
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

  // "No RegExp inside" is the library's first promise (README, CLAUDE.md): a pattern never
  // reaches the host's regex engine. It was kept by care, and one slipped in during this work
  // (a group name tested with `/^\$\d+$/`). Parsed, not searched for: a `/` is also division.
  test('there is no regular expression in the library', () => {
    const src = join(import.meta.dir)
    // EVERY file under src that is not a test, whatever it is called and however deep: the
    // files git tracks, and any it does not track and does not ignore (a new file is checked
    // before it is committed). An ignored file is nobody's source, and a checkout that has
    // one is not a different library (a stale stub under src/docs failed this in one checkout).
    const under = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? under(join(dir, entry.name)) : [join(dir, entry.name)]))
    const listed = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '--', '.'], { cwd: src })
    // with no git (an unpacked copy), every file there is
    const all: string[] = listed.exitCode === 0 ? listed.stdout.toString().split('\n').filter(Boolean).map((f: string) => join(src, f)) : under(src)
    expect(all.length).toBeGreaterThan(12)
    const files = all.filter((f) => !f.endsWith('.test.ts'))
    expect(files.map((f) => f.slice(src.length + 1)).sort()).toEqual(['admit.ts', 'chars.ts', 'code.ts', 'describe.ts', 'engine.ts', 'error.ts', 'index.ts', 'json.ts', 'nodes.ts', 'pattern.ts', 'regex/index.ts', 'regex/parse.ts', 'regex/translate.ts'])
    // What reaches the host's regex engine: a literal, the constructor by name, the three string
    // methods that make a RegExp of a string, and the ways to get at any of them unseen
    // (the global object by name, code made from text).
    const roads = (text: string, name = 'probe.ts'): string[] => {
      const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
      const found: string[] = []
      const visit = (node: ts.Node): void => {
        const at = () => `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
        if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) found.push(`${at()} a regex literal`)
        if (ts.isIdentifier(node) && ['RegExp', 'globalThis', 'eval', 'Function'].includes(node.text)) found.push(`${at()} ${node.text}`)
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['match', 'matchAll', 'search'].includes(node.expression.name.text)) found.push(`${at()} .${node.expression.name.text}()`)
        ts.forEachChild(node, visit)
      }
      visit(source)
      return found
    }
    expect(files.flatMap((f) => roads(readFileSync(f, 'utf8'), f.slice(src.length + 1)))).toEqual([])
    // the check itself: each road is seen, and what only looks like one is not
    const seen = (text: string) => roads(text).length
    for (const road of ['/x+/.test(s)', 'new RegExp("y")', 'RegExp("z")', '`${/q/.source}`', 'let r: RegExp', 'globalThis["Reg" + "Exp"]("a")', 's.match("a+")', 's.search("a+")', 's.matchAll("a")', 'new Function("return /a/")()', 'eval("/a/")'])
      expect(seen(road)).toBeGreaterThan(0)
    for (const not of ['const d = 6 / 2 / 1', 'const s = "/x+/"', 'const t = `/x+/`', '// a comment with /x+/ in it', 'p.matches(s)', 'match(node, ctx, pos)', 's.replace("a", "b")', 's.split(",")'])
      expect(seen(not)).toBe(0)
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

describe('the limits are exact, and the door says what it will not take', () => {
  const optional = (x: unknown) => ({ kind: 'repeat', min: 0, max: 1, item: x })
  /** A sequence whose written-out size is exactly `1 + extra + 999,999`: pieces that reuse one literal, so it costs nothing to make. */
  const sized = (extra: number): Node[] => {
    const doubled: Pattern[] = [pattern.text('a')]
    for (let i = 1; i <= 18; i++) doubled.push(pattern.oneOf(doubled[i - 1]!, doubled[i - 1]!)) // doubled[k] is 2^(k+1) - 1 nodes
    const items = [18, 17, 16, 15, 13, 8, 5, 1, 1].map((k) => doubled[k]!.node)
    expect(items.reduce((n, item) => n + sizeOf(item), 0)).toBe(999_999)
    return [...items, ...Array.from({ length: extra }, () => doubled[0]!.node)]
  }

  test('a pattern of exactly 1,000,000 nodes is taken, and one more is not, by either route', () => {
    expect(sizeOf(fromJSON({ kind: 'sequence', items: sized(0) }).node)).toBe(LIMITS.size)
    expect(() => fromJSON({ kind: 'sequence', items: sized(1) })).toThrow(/\$: written out, this pattern is more than 1000000 nodes/)
    expect(sizeOf(new Pattern(sized(0)).node)).toBe(LIMITS.size)
    expect(() => new Pattern(sized(1))).toThrow(/written out is at most 1000000 nodes, and this one is 1000001 /)
    // the size of a shared piece is worked out once, not once for each place it is used
    const twice = (x: unknown) => ({ kind: 'oneOf', options: [x, x] })
    const reading = work(() => fromJSON(nest({ kind: 'literal', text: 'a' }, LEVELS, twice)))
    expect(reading.sizes).toBeLessThanOrEqual(LEVELS + 1)
    expect(reading.texts).toBeLessThanOrEqual(LEVELS + 1)
  })

  test('several steps are one sequence, a level deeper than the deepest step', () => {
    const deep = (levels: number) => fromJSON(nest({ kind: 'anyChar' }, levels, optional)).node
    expect(new Pattern([deep(LIMITS.depth - 1), deep(LIMITS.depth - 1)]).steps.length).toBe(2)
    expect(() => new Pattern([deep(LIMITS.depth), deep(LIMITS.depth)])).toThrow(/a pattern nests at most 200 deep, and this one is 201/)
    expect(new Pattern(deep(LIMITS.depth)).steps.length).toBe(1) // one step is not wrapped
  })

  test('what the door refuses, with the path', () => {
    const refused = (json: unknown) => (refusal(() => fromJSON(json)) as Error | undefined)?.message
    expect(refused({ kind: 'chars', ranges: [] })).toBe('$.ranges: expected a non-empty list of [from, to] pairs')
    expect(refused({ kind: 'chars', ranges: [[122, 97]] })).toBe('$.ranges[0]: from (122) is after to (97)')
    expect(refused({ kind: 'columns', names: ['a'], widths: [0], separator: null })).toBe('$.widths: expected one whole number > 0 per name')
    expect(refused({ kind: 'repeat', item: { kind: 'anyChar' }, min: 0 })).toBe('$.max: expected a whole number ≥ 0, or null for no limit')
    expect(refused({ kind: 'repeat', item: { kind: 'anyChar' }, min: 0, max: Infinity })).toBe('$.max: expected a whole number ≥ 0, or null for no limit')
    expect(refused({ kind: 'repeat', item: { kind: 'anyChar' }, min: null, max: 1 })).toBe('$.min: expected a whole number ≥ 0')
    // 0.1.0 took any truthy flag as on. Dropping one quietly would change what the pattern matches.
    for (const [json, at] of [
      [{ kind: 'literal', text: 'a', caseless: 1 }, '$.caseless'],
      [{ kind: 'chars', ranges: [[97, 97]], negated: 'yes' }, '$.negated'],
      [{ kind: 'startAt', item: { kind: 'anyChar' }, after: {} }, '$.after'],
      [{ kind: 'separatedBy', item: { kind: 'anyChar' }, separator: { kind: 'literal', text: ',' }, min: 0, trailing: 1 }, '$.trailing'],
    ] as const)
      expect(refused(json)).toStartWith(`${at}: expected true or false, got `)
    for (const off of [false, null, undefined]) {
      expect(fromJSON({ kind: 'literal', text: 'a', caseless: off }).toJSON()).toEqual({ kind: 'literal', text: 'a' })
      expect(fromJSON({ kind: 'chars', ranges: [[97, 97]], negated: off }).matches('a')).toBe(true)
    }
    expect(fromJSON({ kind: 'literal', text: 'a', caseless: true }).matches('A')).toBe(true)
    expect(fromJSON({ kind: 'chars', ranges: [[97, 97]], negated: true }).matches('a')).toBe(false)
  })

  test('a list’s length is read once, and the steps of a pattern are frozen however many there are', () => {
    for (const make of [
      (list: unknown) => ({ kind: 'sequence', items: list }),
      (list: unknown) => ({ kind: 'oneOf', options: list }),
    ]) {
      let lengths = 0
      const list = new Proxy([{ kind: 'anyChar' }, { kind: 'anyChar' }], { get: (t, k, r) => (k === 'length' ? (lengths++ === 0 ? 2 : 1_000) : Reflect.get(t, k, r)) })
      expect(children(fromJSON(make(list)).node).length).toBe(2)
      expect(lengths).toBe(1)
    }
    let lengths = 0
    const steps = new Proxy([{ kind: 'anyChar' }, { kind: 'anyChar' }], { get: (t, k, r) => (k === 'length' ? (lengths++ === 0 ? 2 : 1_000) : Reflect.get(t, k, r)) })
    expect(new Pattern(steps as unknown as Node[]).steps.length).toBe(2)
    expect(lengths).toBe(1)
    for (const p of [pattern, pattern.digit(), pattern.digit().letter(), fromJSON({ kind: 'anyChar' }), new Pattern({ kind: 'anyChar' })]) {
      expect(Object.isFrozen(p.steps)).toBe(true)
      expect(Object.isFrozen(p)).toBe(true)
    }
  })

  test('a piece of 64 nodes is described in a message, and one of 65 is named', () => {
    const chain = (steps: number) => {
      let p = pattern.text(',')
      for (let i = 1; i < steps; i++) p = p.digit()
      return p
    }
    expect(sizeOf(chain(63).node)).toBe(64)
    const described = pattern.columns(['a', 'b'], { separatedBy: chain(63) }).parse('x')
    // described (and cut at 300 characters, as every expectation is)
    expect(described.ok ? [] : described.error.expected).toEqual(['","', `${chain(63).describe().slice(0, 300)}…`])
    // small in nodes is not enough: a piece is described only if its TEXT is small too (2,000)
    const separator = (text: number) => pattern.text(',').text('x'.repeat(text - 1))
    const said = (text: number) => {
      const r = pattern.columns(['a', 'b'], { separatedBy: separator(text) }).parse('x')
      return r.ok ? [] : r.error.expected
    }
    expect(textOf(separator(2_000).node)).toBe(2_000)
    expect(said(2_000)).toEqual(['","', `${separator(2_000).describe().slice(0, 300)}…`])
    expect(said(2_001)).toEqual(['","', 'sequence before b'])
    // a described piece is cut like any expectation, in a refusal from the builder too
    const varying = pattern.oneOrMore(pattern.text('x'.repeat(1_500)))
    expect((refusal(() => pattern.digit().ifPrecededBy(varying)) as Error).message.length).toBeLessThan(700)
    // and no message carries the whole of what it was given
    const huge = '\u0001'.repeat(1_000_000)
    for (const failing of [
      () => pattern.digit().ifPrecededBy(pattern.oneOrMore(pattern.text(huge))),
      () => pattern.digit().as(huge),
      () => pattern.columns([huge, 'b'], { separatedBy: ',' }),
      () => pattern.columns([{ name: huge, width: 3 }]),
      () => pattern.charIn('a'.repeat(100_001)),
    ]) {
      const e = refusal(failing) as Error
      expect(e).toBeInstanceOf(PatternError)
      expect(e.message.length).toBeLessThan(700)
    }
    // a replacement that names a capture the pattern has not: the name by its start, a few of the captures
    const manyCaptures = fromJSON({ kind: 'sequence', items: Array.from({ length: 2_000 }, (_, i) => ({ kind: 'capture', name: `${'n'.repeat(90)}${i}`, item: { kind: 'anyChar' } })) })
    const unknown = refusal(() => manyCaptures.replaceAll('x'.repeat(2_000), '{zz}')) as Error
    expect(unknown).toBeInstanceOf(PatternError)
    expect(unknown.message).toMatch(/^replacement names \{zz\}, but the pattern captures \{n+0\}, \{n+1\}, .*, and 1992 more$/)
    expect(unknown.message.length).toBeLessThan(900)
    expect((refusal(() => manyCaptures.replaceAll('x'.repeat(2_000), `{${'z'.repeat(1_000_000)}}`)) as Error).message.length).toBeLessThan(900)
    expect((refusal(() => pattern.digit().as('d').replaceAll('1', '{e}')) as Error).message).toBe('replacement names {e}, but the pattern captures {d}')
    expect((refusal(() => pattern.digit().replaceAll('1', '{e}')) as Error).message).toBe('replacement names {e}, but the pattern captures nothing')
    // a range string is read up to 100,000 characters, and not past it
    expect(pattern.charIn('a'.repeat(100_000)).matches('a')).toBe(true)
    expect(() => pattern.charsNotIn('ab'.repeat(50_001))).toThrow(/charsNotIn\(\): a range string of 100002 UTF-16 units, and one is at most 100000/)
    // a bad name that is not a string is shown as it is, when that is short by nature
    expect((refusal(() => pattern.digit().as(5 as unknown as string)) as Error).message).toBe('as(): a name is an identifier (not __proto__), got 5')
    expect((refusal(() => pattern.digit().as(true as unknown as string)) as Error).message).toBe('as(): a name is an identifier (not __proto__), got true')
    expect((refusal(() => pattern.digit().as({} as unknown as string)) as Error).message).toBe('as(): a name is an identifier (not __proto__), got object')
    expect((refusal(() => pattern.digit().as('n'.repeat(60) + '!')) as Error).message).toBe(`as(): a name is an identifier (not __proto__), got "${'n'.repeat(40)}…"`)
    const named = pattern.columns(['a', 'b'], { separatedBy: chain(64) }).parse('x')
    expect(named.ok ? [] : named.error.expected).toEqual(['","', 'sequence before b'])
  })

  test('where a parse failed: a line break is U+000A, wherever it is', () => {
    const three = pattern.anyChar().anyChar().anyChar().text('!')
    const where = (input: string) => {
      const r = three.parse(input)
      return r.ok ? null : [r.error.at, r.error.line, r.error.column]
    }
    expect(where('abc?')).toEqual([3, 1, 4])
    expect(where('a\rb?')).toEqual([3, 1, 4]) // a carriage return alone is not a line break
    expect(where('\nab?')).toEqual([3, 2, 3]) // one at the very start is
    expect(where('ab\n?')).toEqual([3, 2, 1])
    expect(where('\n\n\n?')).toEqual([3, 4, 1])
    expect(where('a\r\n?')).toEqual([3, 2, 1])
    expect(where('abc')).toEqual([3, 1, 4])
  })
})

describe('the regex translator’s sweep for options that collide', () => {
  // For each set, the first LATER set that shares a character with it. The four directed rows
  // above never had a later option spanning two earlier ones; five wrong sweeps passed them.
  const subset = (mask: number, points: number): [number, number][] => {
    const out: [number, number][] = []
    for (let i = 0; i < points; i++)
      if (mask & (1 << i)) {
        const last = out[out.length - 1]
        if (last && last[1] === i - 1) last[1] = i
        else out.push([i, i])
      }
    return out
  }
  const pairwise = (sets: [number, number][][]) => sets.map((a, i) => { for (let j = i + 1; j < sets.length; j++) if (intersect(a, sets[j]!).length) return j; return undefined })

  test('it answers as comparing every pair does, for every family of small sets', () => {
    let families = 0
    for (const [count, points] of [[3, 5], [4, 4], [5, 3]] as const) {
      const all = 1 << points
      const masks = new Array<number>(count).fill(0)
      for (;;) {
        const sets = masks.map((m) => subset(m, points))
        families++
        const got = firstOverlaps(sets)
        const want = pairwise(sets)
        for (let i = 0; i < count; i++) if (got[i] !== want[i]) throw new Error(`${JSON.stringify(sets)}: set ${i} meets ${String(got[i])}, not ${String(want[i])}`)
        let d = 0
        while (d < count && ++masks[d]! === all) masks[d++] = 0
        if (d === count) break
      }
    }
    expect(families).toBe(32 ** 3 + 16 ** 4 + 8 ** 5)
  })

  // The small families above fit in a tree of eight gaps, where one half of each lookup hides a
  // fault in the other. These need the whole tree: up to twelve sets over sixty-four points.
  test('and for larger families, drawn at random', () => {
    let seed = 2026
    const next = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), Math.floor((seed / 4294967296) * n))
    let withCollision = 0
    for (let family = 0; family < 6_000; family++) {
      const sets = Array.from({ length: 2 + next(11) }, () =>
        normalize(Array.from({ length: 1 + next(4) }, (): [number, number] => {
          const from = next(64)
          return [from, from + (next(4) === 0 ? next(30) : next(3))]
        }))
      )
      const got = firstOverlaps(sets)
      const want = pairwise(sets)
      for (let i = 0; i < sets.length; i++) if (got[i] !== want[i]) throw new Error(`${JSON.stringify(sets)}: set ${i} meets ${String(got[i])}, not ${String(want[i])}`)
      if (want.some((j) => j !== undefined)) withCollision++
    }
    expect(withCollision).toBeGreaterThan(3_000)
  })

  test('and names the same two options in the refusal', () => {
    const said = (source: string) => /options (\d+) and (\d+) of this \| can both start with (\S+),/.exec((refusal(() => fromRegex(source)) as RegexRefusal).message)?.slice(1)
    expect(said('(?:a|b|[ab])x')).toEqual(['1', '3', 'a'])
    expect(said('(?:[ac]|b|[bc])x')).toEqual(['1', '3', 'c'])
    expect(said('(?:[a-e]|x|[cd]|[de])x')).toEqual(['1', '3', 'cd'])
    expect(said('(?:b|[a-c]|[a-c])x')).toEqual(['1', '2', 'b'])
  })

  // What may come next is kept for every position of a sequence. With a copy of a large set at
  // each, 1,900 lookaheads before a class of 2,000 characters held 300 MB, and a Node with a
  // small heap was killed inside fromRegex. The translator's own union and intersection give
  // the same sets as the general ones and reuse every range that comes through unchanged.
  test('the translator’s set operations answer as the general ones do, and copy only what changes', () => {
    const frozen = (set: [number, number][]) => Object.freeze(set.map((r) => Object.freeze(r))) as unknown as [number, number][]
    for (let a = 0; a < 64; a++)
      for (let b = 0; b < 64; b++) {
        const x = frozen(subset(a, 6)) // frozen: neither operation may write to what it is given
        const y = frozen(subset(b, 6))
        expect(unite(x, y)).toEqual(union(x, y))
        expect(cross(x, y)).toEqual(intersect(x, y))
      }
    const many = Array.from({ length: 2_000 }, (_, i): [number, number] => [i * 10, i * 10 + 3])
    const shared = (made: [number, number][], from: [number, number][]) => made.filter((r) => from.includes(r)).length
    // one more range: every other range is the one it was
    const plusOne = unite(many, [[5, 6]])
    expect([plusOne.length, shared(plusOne, many)]).toEqual([2_001, 2_000])
    // a range that joins two: those two are replaced, the rest are the ones they were
    const joined = unite(many, [[4, 9]])
    expect([joined.length, shared(joined, many)]).toEqual([1_999, 1_998])
    // one character taken out of the middle of a range: its two halves are new, the rest are not
    const without = cross(many, [[0, 11], [13, 0x10ffff]])
    expect([without.length, shared(without, many)]).toEqual([2_001, 1_999])
    // and a result that IS one of its operands is that operand, not a copy of it
    expect(kept(unite(many, [[0, 3]]), many, [[0, 3]])).toBe(many)
    expect(kept(cross(many, [[0, 0x10ffff]]), many, [[0, 0x10ffff]])).toBe(many)
    const other = unite(many, [[5, 6]])
    expect(kept(other, many, [[5, 6]])).toBe(other)
    expect(many.every((r, i) => r[0] === i * 10 && r[1] === i * 10 + 3)).toBe(true)
  })

  test('`meet` is `intersect`, for sets of very different sizes too', () => {
    for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++) expect(meet(subset(a, 6), subset(b, 6))).toEqual(intersect(subset(a, 6), subset(b, 6)))
    const many = Array.from({ length: 5_000 }, (_, i): [number, number] => [i * 4, i * 4 + 1])
    for (const few of [[[2, 9]], [[0, 0], [19_999, 30_000]], [[1, 2], [5, 6], [10_001, 10_002]], []] as [number, number][][]) {
      expect(meet(few, many)).toEqual(intersect(few, many))
      expect(meet(many, few)).toEqual(intersect(few, many))
    }
  })
})

describe('the text a pattern writes out is bounded, as its nodes are', () => {
  // The size limit counted nodes. A million-character literal used in 400 options is 401 nodes
  // and 400 million characters: describe() took a second and 860 MB, toCode() killed the process,
  // and the errors were the engine's own, not this library's.
  test('a pattern of exactly 16,000,000 characters of text is taken, and one more is not, by every route', () => {
    const exactly = 'x'.repeat(LIMITS.text)
    // (messages and numbers are compared, never the patterns: a failure here must not print the text)
    const said = (make: () => unknown) => (refusal(make) as Error | undefined)?.message ?? 'made'
    expect(textOf(pattern.text(exactly).node)).toBe(LIMITS.text)
    expect(textOf(fromJSON({ kind: 'literal', text: exactly }).node)).toBe(LIMITS.text)
    const overAtDoor = '$: written out, this pattern holds more than 16000000 characters of text (a piece used in two places counts twice)'
    expect(said(() => pattern.text(exactly + 'x'))).toBe(overAtDoor)
    expect(said(() => fromJSON({ kind: 'literal', text: exactly + 'x' }))).toBe(overAtDoor)
    // a piece used in two places counts twice: sixteen uses of a million characters fit, seventeen do not
    const million = pattern.text('x'.repeat(1_000_000))
    const uses = (n: number) => Array.from({ length: n }, () => million)
    expect(textOf(pattern.oneOf(...uses(16)).node)).toBe(LIMITS.text)
    expect(said(() => pattern.oneOf(...uses(17)))).toBe(overAtDoor)
    expect(said(() => new Pattern(uses(17).map((p) => p.node)))).toBe('a pattern written out holds at most 16000000 characters of text, and this one holds 17000000 (a piece used in two places counts twice)')
    expect(said(() => fromJSON({ kind: 'sequence', items: uses(17).map((p) => p.node) }))).toBe(overAtDoor)
    // the doubling that counting nodes did not catch: a hundred characters, in half a million nodes
    let p = pattern.text('0123456789'.repeat(10))
    for (let i = 0; i < 17; i++) p = pattern.oneOf(p, p)
    expect([sizeOf(p.node), textOf(p.node)]).toEqual([2 ** 18 - 1, 100 * 2 ** 17])
    const doubled = refusal(() => pattern.oneOf(p, p)) as Error
    expect(2 ** 19 - 1).toBeLessThan(LIMITS.size)
    expect(doubled.message).toBe('$: written out, this pattern holds more than 16000000 characters of text (a piece used in two places counts twice)')
  })

  test('what counts as text: every string a node holds, and sixteen for each range of a class', () => {
    expect(textOf(pattern.text('abc').node)).toBe(3)
    expect(textOf(fromJSON({ kind: 'chars', ranges: [[97, 99], [120, 120]] }).node)).toBe(32)
    expect(textOf(fromJSON({ kind: 'anyChar' }).node)).toBe(0)
    // the whole of a pattern, against a count made from its JSON alone
    const fromJson = (v: unknown, key = ''): number => {
      if (typeof v === 'string') return key === 'kind' ? 0 : v.length
      if (typeof v === 'number') return key === 'widths' ? 4 : 0
      if (Array.isArray(v)) return key === 'ranges' ? v.length * 16 : v.reduce((n: number, x) => n + fromJson(x, key), 0)
      if (v && typeof v === 'object') return Object.entries(v).reduce((n, [k, x]) => n + fromJson(x, k), 0)
      return 0
    }
    const shared = pattern.digits().as('n').text('--')
    const samples = [
      pattern.wordBoundary().letters().as('word').charIn('a-f0-9_').anyCase('Hello'),
      pattern.quoted('"', { escape: '\\' }).balanced('<!--', '-->', { quotes: '"\'' }).restOfLine(),
      pattern.columns(['name', 'qty'], { separatedBy: ',' }).lineBreak().columns([{ name: 'a', width: 3 }, { name: 'bb', width: 5 }]),
      pattern.oneOf(shared, pattern.group(shared).text('x'), 'yy').ifPrecededBy('ab').ifNotFollowedBy(pattern.digit()),
      pattern.listOf(pattern.number().as('n'), { separatedBy: ', ' }).until(';').describedAs('a list of numbers'),
      fromRegex('(?<year>\\d{4})-(\\d\\d)\\b[^\\s]*?end'),
    ]
    for (const sample of samples) expect(textOf(sample.node)).toBe(fromJson(JSON.parse(JSON.stringify(sample))))
    // a class with more ranges than a pattern may hold is refused before its ranges are read
    let reads = 0
    const hollow = new Proxy(new Array(LIMITS.text / 16 + 1), { get: (t, k, r) => (typeof k === 'string' && /^\d+$/.test(k) && reads++, Reflect.get(t, k, r)) })
    expect(() => fromJSON({ kind: 'chars', ranges: hollow })).toThrow(/\$\.ranges: 1000001 ranges, and a pattern holds at most 1000000/)
    expect(reads).toBe(0)
    // exactly as many as a pattern may hold are read (here they merge into one)
    const most = fromJSON({ kind: 'chars', ranges: Array.from({ length: LIMITS.text / 16 }, () => [97, 99]) })
    expect([(most.node as Extract<Node, { kind: 'chars' }>).ranges, textOf(most.node)]).toEqual([[[97, 99]], 16])
  })

  // toCode() recognised a named piece (digit, restOfLine) by writing both out as JSON and
  // comparing the text: the whole inside of every label, three times. 199 labels around 900,000
  // nodes took over half a minute.
  test('toCode() tells a named piece by its shape, and stops at the first difference', () => {
    let inside = pattern.digit()
    for (let i = 0; i < 2_000; i++) inside = inside.digit()
    let labelled = inside.describedAs('level 0')
    for (let i = 1; i < 50; i++) labelled = pattern.group(labelled).describedAs(`level ${i}`)
    const comparing = work(() => labelled.toCode())
    expect(comparing.compared).toBeLessThan(50 * 200) // a few values a label, however much is inside it
    expect(comparing.compared).toBeGreaterThan(50) // and it IS this comparison that is made, at every label
    const rebuilt = new Function('pattern', `return ${labelled.toCode()}`)(pattern) as Pattern
    expect(rebuilt.toJSON()).toEqual(labelled.toJSON())
    // The same, counted by what is READ from the pattern, so that it holds however the comparison
    // is made (writing the piece out as JSON reads all of it, and calls nothing of ours).
    let reads = 0
    const watched = new WeakMap<object, object>()
    const watch = <T,>(value: T): T => {
      if (typeof value !== 'object' || value === null) return value
      let proxy = watched.get(value)
      if (!proxy) watched.set(value, (proxy = new Proxy(value, { get: (t, k, r) => (reads++, watch(Reflect.get(t, k, r))) })))
      return proxy as T
    }
    const items = 2_000
    let plain: unknown = { kind: 'sequence', items: Array.from({ length: items }, () => ({ kind: 'anyChar' })) }
    for (let i = 0; i < 50; i++) plain = { kind: 'describedAs', label: `level ${i}`, item: plain }
    const written = toCode(watch(plain) as Node, NOUNS, { restOfLine: REST_OF_LINE, wordBoundary: WORD_BOUNDARY })
    expect(written.length).toBeGreaterThan(items * 10)
    expect(reads).toBeLessThan(items * 30) // about twenty reads an item to write it once; written out three times at every label was fifty times that
    // and the named pieces are still told
    expect(pattern.digit().letters().restOfLine().lineBreak().wordBoundary().toCode()).toBe('pattern.digit().letters().restOfLine().lineBreak().wordBoundary()')
    expect(fromJSON(JSON.parse(JSON.stringify(pattern.restOfLine().hexDigits(2)))).toCode()).toBe('pattern.restOfLine().hexDigits(2)')
    // a piece that only BEGINS like a named one is not it: a line break and one option more
    const nearly = pattern.oneOf('\r\n', '\n', '\r', 'x').describedAs('a line break')
    expect(nearly.toCode()).not.toBe('pattern.lineBreak()')
    expect((new Function('pattern', `return ${nearly.toCode()}`)(pattern) as Pattern).toJSON()).toEqual(nearly.toJSON())
    const fewer = pattern.oneOf('\r\n', '\n').describedAs('a line break')
    expect(fewer.toCode()).not.toBe('pattern.lineBreak()')
  })

  // toCode() reads a class's label as a range string when it looks like one ("one of a-z"), to
  // write the author's own spelling. A label is anyone's text, up to the text limit: sixteen
  // megabytes of it took 1.7 s and 3 GB, the cost the builder's own limit was put there to stop.
  test('toCode() reads a label as a range string only if it is short enough to be one', () => {
    const ranges = [[97, 98]]
    const long = fromJSON({ kind: 'chars', ranges, label: `one of ${'ab'.repeat(60_000)}` })
    const negated = fromJSON({ kind: 'chars', ranges, negated: true, label: `anything but ${'ab'.repeat(60_000)}` })
    const reading = work(() => expect([long.toCode(), negated.toCode()]).toEqual(["pattern.charIn('ab')", "pattern.charNotIn('ab')"]))
    expect(reading.rangeStringsRead).toBe(0)
    // one that is short enough is still the author's spelling
    const own = fromJSON({ kind: 'chars', ranges: [[48, 57], [97, 102]], label: 'one of a-f0-9' })
    expect(own.toCode()).toBe("pattern.charIn('a-f0-9')")
    const atLimit = fromJSON({ kind: 'chars', ranges, label: `one of ${'ab'.repeat(50_000)}` })
    expect(work(() => expect(atLimit.toCode()).toBe(`pattern.charIn('${'ab'.repeat(50_000)}')`)).rangeStringsRead).toBe(100_000)
    // and the builder's own classes come back as they were written
    expect(pattern.charIn('x-za-c').charsNotIn('0-9').toCode()).toBe("pattern.charIn('x-za-c').charsNotIn('0-9')")
  })

  // The buffer that text is escaped into was made anew for every string: a million one-character
  // strings that each needed an escape took five seconds to write where they had taken a third of one.
  test('quoting many short strings makes no buffer for each', () => {
    quote("'") // the one buffer, if this is the first string that needed it
    const many = work(() => {
      for (let i = 0; i < 5_000; i++) if (quote(i % 2 ? "'" : '\n') !== (i % 2 ? "'\\''" : "'\\n'")) throw new Error('wrong')
    })
    expect(many.buffers).toBe(0)
    // and a string written after a long one is not left with what the long one put there
    const long = "'".repeat(20_000)
    expect(quote(long)).toBe(`'${"\\'".repeat(20_000)}'`)
    expect(quote("a'b")).toBe("'a\\'b'")
    expect(quote('\u0001')).toBe("'\\u0001'")
  })

  // A quoted string was built a character at a time. The same string, from slices.
  test('a quoted string is the one it was, whatever is in it', () => {
    const reference = (s: string) => {
      let out = "'"
      for (const c of s) {
        const cp = c.codePointAt(0)!
        if (c === "'" || c === '\\') out += '\\' + c
        else if (c === '\n') out += '\\n'
        else if (c === '\r') out += '\\r'
        else if (c === '\t') out += '\\t'
        else if (cp < 0x20 || cp === 0x7f || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0x2028 || cp === 0x2029) out += '\\u' + cp.toString(16).padStart(4, '0')
        else out += c
      }
      return out + "'"
    }
    const pieces = ['a', 'Z', ' ', "'", '\\', '\n', '\r', '\t', '\u0000', '\u001f', '\u007f', ' ', ' ', '😀', '\ud83d', '\ude00', 'é', '日', '"', '`', '${', ' ']
    let seed = 99
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
    let checked = 0
    for (let round = 0; round < 4_000; round++) {
      let s = ''
      for (let n = Math.floor(next() * 12); n > 0; n--) s += pieces[Math.floor(next() * pieces.length)]
      checked++
      if (quote(s) !== reference(s)) throw new Error(`quote(${JSON.stringify(s)}) is ${quote(s)}, not ${reference(s)}`)
      if (new Function(`return ${quote(s)}`)() !== s) throw new Error(`quote(${JSON.stringify(s)}) does not read back`)
    }
    expect(checked).toBe(4_000)
    for (const s of pieces) expect(quote(s)).toBe(reference(s))
    expect(quote('plain text')).toBe("'plain text'")
    // long text: escapes on both sides of every chunk of the buffer, a pair across one, runs
    // just under and just over the length that is taken as a slice
    const long: string[] = []
    for (const n of [4_095, 4_096, 4_097, 8_191, 8_192, 8_193, 20_000]) long.push("'".repeat(n), '\u0001'.repeat(n), 'x'.repeat(n) + "'", "'" + 'x'.repeat(n))
    for (let k = 8_180; k < 8_200; k++) long.push('a'.repeat(k) + '\ud83d\ude00' + "'" + 'b', "'".repeat(3) + 'a'.repeat(k) + '\ud83d' + 'b' + '\ude00')
    for (const run of [254, 255, 256, 257, 600]) long.push(('x'.repeat(run) + '\n').repeat(40), '\t' + 'y'.repeat(run), 'y'.repeat(run) + '\t' + 'z'.repeat(run))
    for (let round = 0; round < 30; round++) {
      let s = ''
      for (let n = 3_000 + Math.floor(next() * 9_000); n > 0; n--) s += next() < 0.7 ? 'q' : pieces[Math.floor(next() * pieces.length)]
      long.push(s)
    }
    for (const s of long) if (quote(s) !== reference(s)) throw new Error(`quote differs on a string of ${s.length} starting ${JSON.stringify(s.slice(0, 30))}`)
    expect(long.length).toBeGreaterThan(100)
  })
})

describe('the capture check keeps nothing on a node, and a name is handled a few times however deep it lies', () => {
  // Each node remembered the set of names below it: under 195 levels, 195 copies of every name.
  // 200,000 captures held 2.4 GB after one use, and 370,000 killed the process.
  const captures = (count: number) => ({ kind: 'sequence', items: Array.from({ length: count }, (_, i) => ({ kind: 'capture', name: `c${i}`, item: { kind: 'anyChar' } })) })
  const wrapped = (inner: unknown, levels: number, wrap: (x: unknown, level: number) => unknown) => {
    let node = inner
    for (let i = 0; i < levels; i++) node = wrap(node, i)
    return node
  }
  const firstUse = (json: unknown) => {
    const p = fromJSON(json)
    return work(() => p.find('x', { maxSteps: 10 }))
  }
  const K = 2_000
  const DEEP = 190

  test('names are counted once each under any number of levels', () => {
    // each name is counted where it is captured and once more where it joins its sequence: 2K
    const underSequences = firstUse(wrapped(captures(K), DEEP, (x) => ({ kind: 'sequence', items: [x, { kind: 'anyChar' }] })))
    expect(underSequences.captureNames).toBe(2 * K - 1) // it was DEEP * K
    const underCaptures = firstUse(wrapped(captures(K), DEEP, (x, i) => ({ kind: 'capture', name: `w${i}`, item: x })))
    expect(underCaptures.captureNames).toBe(2 * K - 1 + DEEP)
    const underChoices = firstUse(wrapped(captures(K), DEEP, (x) => ({ kind: 'oneOf', options: [x, { kind: 'anyChar' }] })))
    expect(underChoices.captureNames).toBe(2 * K - 1)
    // a tree of sequences: each name is poured from a smaller set into a larger at most log2(K) times
    let layer: unknown[] = captures(K).items
    while (layer.length > 1) {
      const above: unknown[] = []
      for (let i = 0; i < layer.length; i += 2) above.push(i + 1 < layer.length ? { kind: 'sequence', items: [layer[i], layer[i + 1]] } : layer[i])
      layer = above
    }
    expect(firstUse(layer[0]).captureNames).toBeLessThan(K * (Math.log2(K) / 2 + 2))
    // one big item after many small ones, and before them: the small ones are poured into the big
    const big = captures(K)
    const small = Array.from({ length: 300 }, (_, i) => ({ kind: 'capture', name: `s${i}`, item: { kind: 'anyChar' } }))
    expect(firstUse({ kind: 'sequence', items: [...small, big] }).captureNames).toBeLessThan(2 * K + 3 * 300)
    expect(firstUse({ kind: 'sequence', items: [big, ...small] }).captureNames).toBeLessThan(2 * K + 3 * 300)
  })

  test('two captures of one name that would both be kept are refused, wherever they are; in two options they are not', () => {
    const cap = (name: string, item: unknown = { kind: 'anyChar' }) => ({ kind: 'capture', name, item })
    const seq = (...items: unknown[]) => ({ kind: 'sequence', items })
    const either = (...options: unknown[]) => ({ kind: 'oneOf', options })
    const deep = (x: unknown) => wrapped(x, 150, (y) => seq(y, { kind: 'anyChar' }))
    const refused = (json: unknown) => (refusal(() => fromJSON(json).find('x')) as Error | undefined)?.message ?? 'ok'
    const twiceN = /^\.as\('n'\) appears twice where both would be recorded/
    expect(refused(seq(cap('n'), cap('n')))).toMatch(twiceN)
    expect(refused(seq(cap('n'), deep(cap('n'))))).toMatch(twiceN)
    expect(refused(seq(deep(cap('n')), cap('m'), cap('n')))).toMatch(twiceN)
    expect(refused(cap('n', seq(cap('m'), cap('n'))))).toMatch(twiceN)
    // a name inside another capture, or under a label, is still kept: it clashes with a sibling's
    expect(refused(seq(cap('a', cap('n')), cap('n')))).toMatch(twiceN)
    expect(refused(seq(cap('n'), cap('a', seq(cap('b'), cap('n')))))).toMatch(twiceN)
    expect(refused(seq({ kind: 'describedAs', label: 'x', item: cap('n') }, cap('n')))).toMatch(twiceN)
    expect(refused(seq(cap('n'), { kind: 'describedAs', label: 'x', item: seq(cap('m'), cap('n')) }))).toMatch(twiceN)
    expect(refused(seq({ kind: 'repeat', min: 0, max: 1, item: cap('n') }, cap('n')))).toMatch(twiceN)
    expect(refused(cap('n', deep(cap('n'))))).toMatch(twiceN)
    expect(refused(seq(either(cap('n'), cap('m')), cap('n')))).toMatch(twiceN)
    expect(refused(seq(either(cap('a'), cap('n')), either(cap('n'), cap('b'))))).toMatch(twiceN)
    expect(refused(seq(captures(500), deep(cap('c250'))))).toMatch(/^\.as\('c250'\) appears twice/)
    expect(refused(seq(deep(cap('c250')), captures(500)))).toMatch(/^\.as\('c250'\) appears twice/)
    // only one option matches, so options may share a name, at any depth
    expect(refused(either(cap('n'), cap('n')))).toBe('ok')
    expect(refused(either(deep(cap('n')), seq(cap('n'), cap('m')), cap('m')))).toBe('ok')
    expect(refused(seq(either(cap('n'), cap('n')), cap('m')))).toBe('ok')
    // a piece that records a name, used twice: refused in a sequence, fine in a choice
    const piece = pattern.digit().as('d')
    expect((refusal(() => pattern.group(piece).group(piece).find('12')) as Error).message).toMatch(/^\.as\('d'\) appears twice/)
    expect(pattern.oneOf(piece, pattern.text('x').group(piece)).find('x1')?.captures).toEqual({ d: '1' })
    // and a pattern that is fine gives its captures as before
    expect(fromJSON(seq(cap('a'), either(cap('b'), cap('c')), cap('d', seq(cap('e'), { kind: 'anyChar' })))).parse('xyzw').captures).toEqual({ a: 'x', b: 'y', d: 'zw', e: 'z' })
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
  /**
   * The pattern a regex becomes finds what the regex finds; so does the pattern its `toCode()`
   * builds (which may word a set differently, so it is compared by what it finds); and its JSON
   * reads back the same.
   */
  const faithful = (source: string, flags: string, inputs: string[]) => {
    const p = fromRegex(source, flags)
    const native = new RegExp(source, flags)
    const rebuilt = new Function('pattern', `return ${p.toCode()}`)(pattern) as Pattern
    for (const input of inputs) {
      const want = native.exec(input)
      const found = (q: Pattern) => {
        const got = q.find(input)
        return got ? `${got.start}:${got.text}` : 'none'
      }
      const wanted = want ? `${want.index}:${want[0]}` : 'none'
      if (found(p) !== wanted) throw new Error(`/${source}/${flags} on ${JSON.stringify(input)}: regex ${wanted}, pattern ${found(p)}`)
      if (found(rebuilt) !== wanted) throw new Error(`/${source}/${flags} on ${JSON.stringify(input)}: regex ${wanted}, the pattern its code builds ${found(rebuilt)}`)
    }
    expect(fromJSON(JSON.parse(JSON.stringify(p))).toJSON()).toEqual(p.toJSON())
    return p
  }

  // 0.1.0 made a character class with no ranges for these: a node no pattern may hold. Its JSON
  // could not be read back and its toCode() did not run; once the translator's output went
  // through the validator, the regex itself was refused, with an error that had no code.
  test('an empty class and a lazy match-anything translate to patterns that can be saved', () => {
    const inputs = ['', 'a', 'b', 'ab', 'xx', '/* a */ b <?x?> */', 'aXb\nb', '<?x\n?>']
    for (const [source, flags] of [['[]', ''], ['a[]', ''], ['a[]|b', ''], ['x(?![])', ''], ['[]{1,3}|a', ''], ['[^]*?x', ''], ['\\/\\*[^]*?\\*\\/', ''], ['<\\?[^]+?\\?>', ''], ['[^]*?b', 's'], ['[^\\s\\S]|a', ''], ['[^]', '']] as const)
      faithful(source, flags, inputs)
    expect(fromRegex('[^]*?x').toJSON()).toEqual(fromRegex('[\\s\\S]*?x').toJSON())
    expect(fromRegex('a[]|b').describe()).toContain('a character from an empty set')
    expect(fromRegex('([^]*?)b').parse('aab').captures).toEqual({ $1: 'aa' })
  })

  // A lookbehind must END where it stands, so a lazy quantifier at its end is not "the fewest":
  // `(?<=abc*?)` was read as `(?<=ab)`, and missed the position after "abc".
  test('a lazy quantifier in a lookbehind is read as greedy, and a lookbehind of varying length is refused', () => {
    expect(new RegExp('(?<=abc*?)x').exec('abcx')?.index).toBe(3) // what the regex does
    for (const source of ['(?<=abc*?)x', '(?<=ab+?)x', '(?<!ab??)x', '(?<=a|bc*?)x']) expect(code(source)).toBe('lookbehind')
    faithful('(?<=ab{2}?)x', '', ['abbx', 'abx', 'abbbx', 'x'])
    faithful('(?<=a(?=b*?))b', '', ['ab', 'b', 'aab']) // a lookahead inside is still its own thing
    faithful('(?=ab*?)a', '', ['ab', 'a', 'ba'])
  })

  // Each lazy quantifier writes what follows it twice (once as where its run stops), so a row of
  // them doubles the pattern. This row used to say a regex could not reach the size limit.
  test('a regex that becomes too large a pattern is refused with a code', () => {
    const lazies = (n: number) => Array.from({ length: n }, (_, i) => `${String.fromCharCode(97 + i)}*?`).join('') + '!'
    const twelve = faithful(lazies(12), '', ['!', 'abc!', 'ba!', 'x'])
    expect(sizeOf(twelve.node)).toBeGreaterThan(10_000)
    expect(sizeOf(fromRegex(lazies(16)).node)).toBeLessThan(LIMITS.size)
    const tooMany = refusal(() => fromRegex(lazies(18))) as RegexRefusal
    expect(tooMany).toBeInstanceOf(RegexRefusal)
    expect([tooMany.code, tooMany.message]).toEqual(['too-large', expect.stringContaining('more than 1000000 nodes written out')])
    expect(code('[a]*?' + '\\b'.repeat(45_000))).toBe('too-large')
    // translating a shared piece measures it once
    expect(work(() => fromRegex(lazies(16))).sizes).toBeLessThan(2_000)
    // without a lazy quantifier, the densest thing a regex can say is \b: six nodes a character,
    // and nearly 200 characters of text (four uses of the class of word characters, with its name)
    const boundaries = fromRegex('\\b'.repeat(30_000))
    expect([sizeOf(boundaries.node), textOf(boundaries.node)]).toEqual([12 * 30_000 + 1, 395 * 30_000])
    // so the longest row of them the source limit allows is refused for its text, with a code
    const tooMuchText = refusal(() => fromRegex('\\b'.repeat(MAX_REGEX_SOURCE / 2))) as RegexRefusal
    expect([tooMuchText.code, tooMuchText.message]).toEqual(['too-large', expect.stringContaining('more than 16000000 characters of text written out')])
    // a short row of lazy quantifiers before long text: few nodes, and the text written 2^17 times
    expect(code('a*?'.repeat(17) + 'b'.repeat(10))).toBe('ok')
    const repeated = refusal(() => fromRegex('a*?'.repeat(17) + 'b'.repeat(1_000))) as RegexRefusal
    expect([repeated.code, repeated.message]).toEqual(['too-large', expect.stringContaining('characters of text written out')])
  })

  // What follows an alternation ALWAYS succeeds if any one option does (an empty option, here):
  // then nothing before it can be sent back for less, and no refusal is due.
  test('an alternation with an option that always matches lets what comes before it run to its end', () => {
    faithful(',{1,3}(?:\\s|,||c)', '', [',,', ',,,,', ', c', ',c', ',', 'x'])
    faithful('\\d+(?:a|)', '', ['12a', '12', '1b', 'a'])
    expect(code('\\d+(?:a|\\d)')).toBe('repetition-backtracks') // and without one, the refusal stands
  })

  // Wrong answers a mutation run found the suite could not see: each of these regexes needs the
  // refusal, or the result, that the translator's rule about what may come next gives it.
  test('the refusals that keep a translation exact, and the results they protect', () => {
    // a repetition before an alternation ANY of whose options can start as the repetition does
    expect(code('\\d+(?:a|\\d)')).toBe('repetition-backtracks')
    expect(code('\\d+(?:\\d|a)')).toBe('repetition-backtracks')
    expect(code('\\d+(?:a|b|\\d|c)')).toBe('repetition-backtracks')
    // a last option that can match nothing, before something an earlier option can start as
    expect(code('(?:a|)a')).toBe('alternation-backtracks')
    expect(code('(?:b|a|)a')).toBe('alternation-backtracks')
    faithful('(?:a|)b', '', ['ab', 'b', 'a', 'aab'])
    // a choice of nothing but options that can never match never matches
    faithful('(?:[]|[])a', '', ['a', 'aa', ''])
    faithful('x(?:[]|[])|y', '', ['x', 'y', 'xy'])
    // a lazy quantifier inside a repetition inside a lookbehind is still inside the lookbehind
    expect(code('(?<=(?:ba*?){1})x')).toBe('lookbehind')
    expect(new RegExp('(?<=(?:ba*?){1})x').exec('baax')?.index).toBe(3)
    // `[]` is one character wide, as any class is, so these lookbehinds are of one length
    for (const [source, inputs] of [
      ['(?<=(?:[]x|ax)!)b', ['ax!b', 'x!b', '!b', 'aax!b']],
      ['(?<=a(?:[]x|bx))c', ['abxc', 'axc', 'bxc']],
      ['(?<=(?=[]a|bc)b)c', ['bc', 'ac', 'abc']],
    ] as const)
      faithful(source, '', [...inputs])
  })

  // A row of lazy quantifiers: each puts what follows it a level deeper, and stripped the
  // captures from all of it again. 1,250 in a row took 25 s and 3 GB to refuse, and another
  // row ran Node out of memory. COUNTED: the work is bounded, and it is small.
  test('a row of lazy quantifiers is refused on the way down, and nothing is stripped twice', () => {
    const row = (n: number, each: (letter: string) => string) => Array.from({ length: n }, (_, i) => each(String.fromCharCode(97 + (i % 26)))).join('') + '!'
    const said = (source: string) => {
      const e = refusal(() => fromRegex(source)) as RegexRefusal
      return [e.code, e.message.slice(0, 46), budget.work] as const
    }
    for (const each of [(c: string) => `${c}*?`, (c: string) => `(${c}*?)`, (c: string) => `[^${c}]+?`]) {
      const [code150, message150, work150] = said(row(150, each))
      expect(code150).toBe('too-large')
      expect(message150).toMatch(/^this regex becomes a pattern nested 45\d deep/)
      expect(work150).toBeLessThan(160_000)
      const [code201, message201] = said(row(201, each))
      expect(code201).toBe('too-large')
      expect(message201).toMatch(/^more than 200 lazy quantifiers follow one an/)
      const [code1250, , work1250] = said(row(1_250, each))
      expect(code1250).toBe('too-large')
      expect(work1250).toBeLessThan(2_500_000)
    }
    // and a row that fits is the pattern it was
    expect(code(row(17, (c) => `${c}*?`))).toBe('ok')
  })

  // The count of open lazy quantifiers is of those ONE INSIDE THE NEXT. Lazy quantifiers side by
  // side (each in a lookahead, an optional group, an option of its own) are not a row.
  test('many lazy quantifiers that are not one inside the next are not a row', () => {
    for (const source of ['(?=a*?b)'.repeat(250), '(?:a*?x)?'.repeat(250), `(?:${Array.from({ length: 250 }, () => 'a*?b').join('|')})`, '(?=a*?b*?!)'.repeat(201)]) expect(code(source)).toBe('ok')
    faithful('(?=a*?b)'.repeat(210) + 'a', '', ['ab', 'aab', 'b', 'a'])
  })

  // What follows a lazy quantifier is also where its run stops, there without its captures.
  test('what follows a lazy quantifier is stripped of its captures, whatever holds them, and only where there are any', () => {
    for (const [source, inputs, captured] of [
      ['a*?(?:(b)|c)', ['aab', 'c', 'ab', 'x', 'aac'], { $1: 'b' }],
      ['a*?(?:(b)x)?', ['aabx', 'bx', 'a', '', 'ab'], {}],
      ['a*?(?=(?:b|c))(b)', ['aab', 'ac', 'b'], { $1: 'b' }],
    ] as const) {
      faithful(source, '', [...inputs])
      expect(fromRegex(source).find(inputs[0])?.captures ?? {}).toEqual(captured)
    }
    const row = (n: number, each: (letter: string) => string) => Array.from({ length: n }, (_, i) => each(String.fromCharCode(97 + (i % 26)))).join('') + '!'
    // nothing captures: nothing is rebuilt, however long the row
    expect(work(() => code(row(17, (c) => `${c}*?`))).stripped).toBe(0)
    expect(work(() => code(row(150, (c) => `${c}*?`))).stripped).toBe(0)
    // each capture is taken off once, and the sequence around it rebuilt once
    expect(work(() => code(row(17, (c) => `(${c}*?)`))).stripped).toBe(32)
    expect(work(() => code(row(150, (c) => `(${c}*?)`))).stripped).toBe(298)
  })

  // What the translator counts, pinned: a change to what is charged for shows here, by name.
  test('the work each kind of regex is charged', () => {
    const charged = (source: string, flags = '') => {
      code(source, flags)
      return budget.work
    }
    expect({
      'a': charged('a'),
      'abc': charged('abc'),
      '(?:a|b)c': charged('(?:a|b)c'),
      'a*b': charged('a*b'),
      '[^a]+x': charged('[^a]+x'),
      '\\bfoo\\b': charged('\\bfoo\\b'),
      '(a)(b)': charged('(a)(b)'),
      'a*?b': charged('a*?b'),
      '(a*?)b(c)': charged('(a*?)b(c)'),
      '(?<=ab)c': charged('(?<=ab)c'),
      '(?=a)(?!b)\\w': charged('(?=a)(?!b)\\w'),
      '[a-c]{2,3}(?:x|y|z)\\d': charged('[a-c]{2,3}(?:x|y|z)\\d'),
      '[à-ÿ] with i': charged('[à-ÿ]', 'i'),
      'twelve lazy quantifiers': charged('a*?b*?c*?d*?e*?f*?g*?h*?i*?j*?k*?l*?!'),
    }).toEqual({
      'a': 1,
      'abc': 10,
      '(?:a|b)c': 19,
      'a*b': 22,
      '[^a]+x': 14,
      '\\bfoo\\b': 16,
      '(a)(b)': 11,
      'a*?b': 17,
      '(a*?)b(c)': 30,
      '(?<=ab)c': 14,
      '(?=a)(?!b)\\w': 18,
      '[a-c]{2,3}(?:x|y|z)\\d': 41,
      '[à-ÿ] with i': 32,
      'twelve lazy quantifiers': 688,
    })
  })

  test('whatever a regex is, fromRegex returns a pattern or throws a RegexRefusal with a code', () => {
    const lazies = Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(97 + i)}*?`).join('')
    const sources = ['[]', 'a[]|b', '[^]*?x', lazies + '!', '(?<=abc*?)', '(?<=[]|a)b', '[]*?a', '(?:[])+', '(?<![])a', '\\b[]\\b', '(' + lazies + ')!', '[\\u{10000}-\\u{10FFFF}]', '(?<=\\u{1F600})a', 'a{2,1}', '(?<n>a)\\k<n>', '\\1(a)', '(a)|b*?c', 'a**', '[z-a]', '(?<__proto__>a)']
    sources.push('(a)(?<$1>b)', '(?<$2>a)(b)', '(?<n>a)(?<n>b)', '(?<n>a)|(?<n>b)', '(a)|(?<$1>b)', '(?=c{1,3}((?:b)*?))', '(?=(a*?))b', '(?<=([^]*?))a', '(?!(b+?))a', '(?:(a*?)b)+', '(?<=(?:a|[])b)c', '(?:[]|[])a', '(?<!(?:,|[]|a|\\d){2})x')
    let translated = 0
    for (const source of sources)
      for (const flags of ['', 'i', 's', 'm', 'u', 'iu']) {
        let made: Pattern
        try {
          made = fromRegex(source, flags)
        } catch (e) {
          if (!(e instanceof RegexRefusal) || typeof e.code !== 'string') throw new Error(`/${source}/${flags}: ${(e as Error).name}: ${(e as Error).message}`)
          continue
        }
        translated++
        // and a pattern it returns can be used: the checks a pattern gets on first use pass
        try {
          made.find('abc', { maxSteps: 100_000 })
        } catch (e) {
          if (!(e instanceof PatternBudgetError)) throw new Error(`/${source}/${flags} translated to a pattern that cannot be used: ${(e as Error).message}`)
        }
      }
    expect(translated).toBeGreaterThan(30)
    // a group named like the number of a group with no name: two groups under one key, in a
    // sequence (both would be kept) or in a choice (the pattern would report the named one where
    // the regex's own group of that number is unset)
    const ten = '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)'
    for (const [source, at] of [['(a)(?<$1>b)', 3], ['(?<$2>a)(b)', 0], ['(x)(a)(?<$2>b)', 6], ['(a)|(?<$1>b)', 4], ['(?:(a)|(?<$1>b))c', 7], [`${ten}|(?<$10>k)`, 31], [`(?<$10>k)|${ten}`, 0], [`${ten.slice(0, 27)}|(?<$9>k)`, 28], ['(?<$19>k)|' + '(a)'.repeat(19), 0]] as const) {
      const borrowed = refusal(() => fromRegex(source)) as RegexRefusal
      expect(borrowed).toBeInstanceOf(RegexRefusal)
      expect([borrowed.code, borrowed.at, borrowed.message]).toEqual(['capture-name', at, expect.stringMatching(/^this group is named \$\d+, which is what group \d+, a group with no name, is called/)])
    }
    // its own number, or the number of no group, is only a name
    expect(fromRegex('(?<$1>a)(b)').parse('ab').captures).toEqual({ $1: 'a', $2: 'b' })
    expect(fromRegex('(?<$3>a)(b)').parse('ab').captures).toEqual({ $3: 'a', $2: 'b' })
    expect(fromRegex(`${ten}(?<$1x>k)(?<$>l)(?<x$1>m)`).parse('abcdefghijklm').captures).toMatchObject({ $1: 'a', $10: 'j', $1x: 'k', $: 'l', x$1: 'm' })
    expect(fromRegex('(?<$1>a)(?<$2>b)').parse('ab').captures).toEqual({ $1: 'a', $2: 'b' })
    // the same name on two groups that can both match: refused, where the second one is
    const clash = refusal(() => fromRegex('(?<n>a)x(?<n>b)')) as RegexRefusal
    expect(clash).toBeInstanceOf(RegexRefusal)
    expect([clash.code, clash.at, clash.message]).toEqual(['capture-name', 8, expect.stringContaining('would be kept under the one name "n"')])
    // to a caller of the builder it is the error it always was, of the class it always was
    const plain = refusal(() => pattern.digit().as('n').letter().as('n').find('1a')) as PatternError
    expect([plain.constructor, plain.name, Reflect.ownKeys(plain).filter((k) => typeof k === 'symbol')]).toEqual([PatternError, 'PatternError', []])
    // the same name in two options of a choice is fine: only one of them can match
    expect(fromRegex('(?<n>a)|(?<n>b)').find('xb')?.captures).toEqual({ n: 'b' })
    // a lazy capture in a lookahead is refused like any capture there (it was returned, and then failed on first use)
    expect(code('(?=c{1,3}((?:b)*?))')).toBe('capture-in-lookahead')
    expect(code('(?=(a*?))b')).toBe('capture-in-lookahead')
    // and so is one in a repetition, by every way out of the lazy path
    for (const source of ['(?:c{2}((?:1)+?))+', '(?:(a+?)b)+', '(?:x(a+?))+', '(?:(a+?))+']) expect(code(source)).toBe('capture-in-repetition')
    // an option that can never match is left out
    expect(fromRegex('(?:a|[])b').toJSON()).toEqual(fromRegex('ab').toJSON())
    expect(fromRegex('(?<=(?:a|[]|c))x').find('cx')?.start).toBe(1)
  })

  // The source limit bounds what is read; these are short regexes that asked for seconds of
  // work, each a set operation repeated for every option. COUNTED, not timed: the work a regex
  // may ask for is a small multiple of its length, or it is refused.
  test('translation work is counted, and stays near the length of the regex', () => {
    const spent = (source: string, flags = '') => {
      const outcome = code(source, flags)
      return [outcome, budget.work / source.length] as const
    }
    const char = (i: number) => String.fromCodePoint(0x4e00 + i)
    const apart = Array.from({ length: 20_000 }, (_, i) => char(i * 2)) // options that do not merge into one range
    const shuffled = apart.map((c, i) => apart[(i * 7919) % apart.length]!)
    for (const source of [
      `(?:${apart.join('|')})x`,
      `(?:${shuffled.join('|')})x`,
      `(?:${apart.join('|')}|)[${Array.from({ length: 10_500 }, (_, i) => char(i * 2 + 1)).join('')}]`,
      `(?:${apart.slice(0, 8_000).map((c, i) => `[${c}${char(i * 2 + 40_001)}]`).join('|')})x`,
      `${apart.slice(0, 500).map((c) => c + '?').join('')}x`,
    ]) {
      const [outcome, perCharacter] = spent(source)
      expect(outcome).toBe('ok')
      expect(perCharacter).toBeLessThan(source.length < 2_000 ? 400 : 12)
    }
    // A shape that IS quadratic, and is not fixed: every optional item adds a character to what
    // may come next, so each of n items handles a set of up to n. The count is what stops it.
    const optionals = `${apart.slice(0, 10_000).map((c) => c + '?').join('')}x`
    expect(code(optionals)).toBe('too-large')
    expect(budget.work).toBeLessThan(MAX_TRANSLATION_WORK + 3 * 10_000)
    // the limit itself: twenty different sets of 196,608 characters under iu fit, and twenty-one do not
    const wide = (n: number) => Array.from({ length: n }, (_, i) => `[\\u{${(0x20000 + i).toString(16)}}-\\u{${(0x4ffff + i).toString(16)}}]`).join('')
    expect(20 * 196_608).toBeLessThan(MAX_TRANSLATION_WORK)
    expect(21 * 196_608).toBeGreaterThan(MAX_TRANSLATION_WORK)
    expect(code(wide(20), 'iu')).toBe('ok')
    expect(code(wide(21), 'iu')).toBe('too-large')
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
