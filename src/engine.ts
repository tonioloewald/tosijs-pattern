/**
 * The engine: a PEG interpreter over the node tree.
 *
 * Semantics, stated plainly (see DECISIONS.md):
 *   - `oneOf` is ORDERED: the first option that matches wins, and the others are never tried
 *     after it, even if the rest of the pattern then fails.
 *   - Repetition is POSSESSIVE: it takes as many as it can and never gives any back. So
 *     `pattern.digits().text('5')` never matches `"1235"`: the digits took the 5.
 *   - Nothing backtracks except inside one `oneOf` (trying the next option) and the zero-width
 *     checks. That is what makes a pattern's cost readable from its shape.
 *
 * Every node visit and every character a loop consumes is one STEP, counted against a budget.
 * Exceeding it throws `PatternBudgetError`: a pattern's worst case is bounded by the caller,
 * not discovered by them.
 */
import type { Node } from './nodes'
import { capturing, fixedWidth, metaOf, sizeOf, textOf } from './nodes'
import { inRanges, inTable, rangeTable, TABLE_FROM } from './chars'
import { describe as describeNode } from './describe'

export type Captures = Record<string, unknown>

/** What a node matched: where it ended, what it captured, and its value. */
export interface Hit {
  /** Where the match begins, when that is not where it was tried: after a `startAt` skip. */
  start?: number
  end: number
  caps: Captures | null
  /** Each capture's matched TEXT, by name (`caps` holds its value). Absent where `caps` is null. */
  texts?: Texts | null
  value: unknown
}

export type Texts = Record<string, string>

export class PatternBudgetError extends Error {
  readonly steps: number
  constructor(steps: number) {
    super(
      `pattern exceeded its step budget (${steps} steps). Raise maxSteps, or narrow the pattern.`
    )
    this.name = 'PatternBudgetError'
    this.steps = steps
  }
}

export interface Context {
  input: string
  steps: number
  maxSteps: number
  /** The farthest position any primitive failed at, and what it expected there. */
  farthest: number
  expected: Set<string>
  /** > 0 inside a zero-width check, whose failures are not the user's errors. */
  quiet: number
  /**
   * Per skip node: tried from `from`, its target first matched at `at` (-1: nowhere after).
   * The answer is the same from any position in [from, at], so a search reuses it instead of
   * scanning again from every start: that keeps `find`/`findAll` with a skip linear.
   */
  skips?: Map<Node, { from: number; at: number }>
}

export function context(input: string, maxSteps: number): Context {
  return {
    input,
    steps: 0,
    maxSteps,
    farthest: -1,
    expected: new Set(),
    quiet: 0,
  }
}

const step = (ctx: Context, n = 1) => {
  ctx.steps += n
  if (ctx.steps > ctx.maxSteps) throw new PatternBudgetError(ctx.steps)
}
/** Count work done outside the engine against the same budget (a replacement's output). */
export const charge = step

function fail(ctx: Context, at: number, what: string): null {
  if (ctx.quiet) return null
  if (at > ctx.farthest) {
    ctx.farthest = at
    ctx.expected = new Set([what])
  } else if (at === ctx.farthest) ctx.expected.add(what)
  return null
}

/**
 * Failure messages, built once per node. A check that fails says what it wanted, and building
 * that again at every failure made a failed check cost the size of the pattern's own text (a
 * long literal, a long label, a separator's description), which no step paid for. The same
 * string each time also means the host hashes it once.
 */
/** How many messages have been built, so a test can COUNT that work (it is never timed). */
export const built = { messages: 0 }
function said(node: Node, key: string | number, build: () => string): string {
  const meta = metaOf(node)
  const m = (meta.messages ??= new Map())
  let s = m.get(key)
  if (s === undefined) {
    built.messages++
    s = build()
    // Bounded, whatever it names: a message is for a person, and the engine keys a set by it.
    if (s.length > MESSAGE_MAX) s = `${s.slice(0, MESSAGE_MAX)}…`
    m.set(key, s)
  }
  return s
}
const MESSAGE_MAX = 300
/** What `node` expects, in words: `expectation`, built once. */
const wants = (node: Node): string => said(node, '', () => expectation(node))

/** A long literal is shown by its start: a message is for a person, not a copy of the pattern. */
const SHOWN = 60

/** The code point at `pos` and how many UTF-16 units it takes. */
function charAt(input: string, pos: number): [number, number] | null {
  if (pos >= input.length) return null
  const cp = input.codePointAt(pos)!
  return [cp, cp > 0xffff ? 2 : 1]
}

/** A label for a node in "expected …" messages. */
export function expectation(node: Node): string {
  switch (node.kind) {
    case 'literal':
      return node.text.length > SHOWN
        ? `${JSON.stringify(node.text.slice(0, SHOWN))}… (${node.text.length} characters)`
        : JSON.stringify(node.text)
    case 'chars':
      return node.label ?? 'a matching character'
    case 'anyChar':
      return 'any character'
    case 'describedAs':
      return node.label
    case 'number':
      return 'a number'
    case 'integer':
      return 'an integer'
    case 'columns':
      return 'a row'
    case 'indentedBlock':
      return 'an indented block'
    case 'end':
      return 'the end of the input'
    case 'lineEnd':
      return 'the end of a line'
    case 'start':
      return 'the start of the input'
    case 'lineStart':
      return 'the start of a line'
    case 'quoted':
      return `a ${node.quote}-quoted string`
    case 'balanced':
      return `a balanced ${node.open}…${node.close}`
    default:
      return node.kind
  }
}

/** Is `text` at `pos`? */
function hasText(ctx: Context, text: string, pos: number): boolean {
  step(ctx, text.length)
  return ctx.input.startsWith(text, pos)
}

const isDigit = (c: number) => c >= 48 && c <= 57
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** Whether a `chars` node's ranges hold a code point: a long list is searched as a flat table. */
function has(node: Extract<Node, { kind: 'chars' }>, cp: number): boolean {
  const ranges = node.ranges
  if (ranges.length < TABLE_FROM) return inRanges(ranges, cp)
  const meta = metaOf(node)
  return inTable((meta.table ??= rangeTable(ranges)), cp)
}

/** A look-behind's width (`fixedWidth` works it out once per node). */
function widthOf(item: Node): number {
  const w = fixedWidth(item)
  if (w === null) throw new Error('a look-behind must have one fixed length') // refused before the engine runs
  return w
}

/**
 * A node in a few words, for a message. A full description of a large pattern is as large as the
 * pattern written out (and one that reuses pieces is far larger than the pattern), so only a
 * small one is described; a large one is named by its kind. Small in nodes AND in text: one
 * literal of fifteen million characters is a single node, and its description was a message of
 * ninety million.
 */
export function brief(node: Node): string {
  if (sizeOf(node) > BRIEF_NODES || textOf(node) > BRIEF_TEXT) return expectation(node)
  const said = describeNode(node)
  return said.length > MESSAGE_MAX ? `${said.slice(0, MESSAGE_MAX)}…` : said
}
const BRIEF_NODES = 64
/** A named class counts about thirty characters (its ranges and its two names), so 64 of them fit. */
const BRIEF_TEXT = 2_000

export function match(node: Node, ctx: Context, pos: number): Hit | null {
  step(ctx)
  const input = ctx.input
  switch (node.kind) {
    case 'literal': {
      const t = node.text
      step(ctx, t.length)
      const got = input.slice(pos, pos + t.length)
      const ok = node.caseless
        ? got.toLowerCase() === t.toLowerCase()
        : got === t
      return ok
        ? { end: pos + t.length, caps: null, value: got }
        : fail(ctx, pos, wants(node))
    }
    case 'chars': {
      const c = charAt(input, pos)
      if (!c || has(node, c[0]) === !!node.negated)
        return fail(ctx, pos, wants(node))
      return {
        end: pos + c[1],
        caps: null,
        value: input.slice(pos, pos + c[1]),
      }
    }
    case 'anyChar': {
      const c = charAt(input, pos)
      if (!c) return fail(ctx, pos, 'any character')
      return {
        end: pos + c[1],
        caps: null,
        value: input.slice(pos, pos + c[1]),
      }
    }
    case 'sequence': {
      let at = pos
      let caps: Captures | null = null
      let texts: Texts | null = null
      let start: number | undefined
      let last: Hit | null = null
      for (let i = 0; i < node.items.length; i++) { // charged: by match()
        const h = match(node.items[i]!, ctx, at)
        if (!h) return null
        if (i === 0) start = h.start
        at = h.end
        // A hit owns its captures (nothing else holds them), so the first item's are taken as
        // they are and the rest added to them: no capture is copied twice.
        if (h.caps) caps = caps ? Object.assign(caps, h.caps) : h.caps
        if (h.texts) texts = texts ? Object.assign(texts, h.texts) : h.texts
        last = h
      }
      if (start === undefined) return { end: at, caps, texts, value: input.slice(pos, at) }
      // After a skip, the match is what follows it: one step's own value, or the text.
      const value = node.items.length === 2 && node.items[0]!.kind === 'startAt' ? last!.value : input.slice(start, at)
      return { start, end: at, caps, texts, value }
    }
    case 'oneOf': {
      for (const option of node.options) { // charged: by match()
        const h = match(option, ctx, pos)
        if (h) return h
      }
      return null
    }
    case 'repeat': {
      let at = pos
      let count = 0
      // Items are listed only when they can capture; otherwise the value is the text, and
      // nothing is kept per item.
      const collect = capturing(node.item)
      const items: unknown[] = []
      let hasCaps = false
      let lastCaps: Captures | null = null
      let lastTexts: Texts | null = null
      while (node.max === null || count < node.max) { // charged: by match()
        const h = match(node.item, ctx, at)
        if (!h) break
        count++
        if (h.caps) hasCaps = true
        lastCaps = h.caps
        lastTexts = h.texts ?? null
        if (collect) items.push(h.caps ?? h.value)
        if (h.end === at) {
          // A zero-width item would repeat forever; one empty match stands for the rest.
          if (count < node.min) count = node.min
          break
        }
        at = h.end
      }
      if (count < node.min) return null
      // At most one is not a list: an optional item's captures pass straight through.
      if (node.max === 1)
        return { end: at, caps: lastCaps, texts: lastTexts, value: input.slice(pos, at) }
      // Text, unless the items captured: then the list of their captures (see DECISIONS.md).
      return { end: at, caps: null, value: hasCaps ? items : input.slice(pos, at) }
    }
    case 'followedBy': {
      ctx.quiet++
      const h = match(node.item, ctx, pos)
      ctx.quiet--
      return h
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, wants(node.item))
    }
    case 'notFollowedBy': {
      ctx.quiet++
      const h = match(node.item, ctx, pos)
      ctx.quiet--
      return h
        ? fail(ctx, pos, said(node, 'not', () => `not ${expectation(node.item)}`))
        : { end: pos, caps: null, value: '' }
    }
    case 'precededBy':
    case 'notPrecededBy': {
      // Look back a FIXED distance, once: the item's width in code points (the builder, fromJSON
      // and the first-use check refuse a look-behind whose width varies). So the check's work is
      // the item's, never a scan of the text before. Not enough text before: it is not there.
      const width = widthOf(node.item)
      let from = pos < width ? -1 : pos // fewer units than code points needed: cannot be there
      for (let k = 0; k < width && from >= 0; k++) {
        step(ctx)
        if (from === 0) from = -1
        else from -= from >= 2 && isLow(input.charCodeAt(from - 1)) && isHigh(input.charCodeAt(from - 2)) ? 2 : 1
      }
      let seen = false
      if (from >= 0) {
        ctx.quiet++
        const h = match(node.item, ctx, from)
        ctx.quiet--
        seen = !!h && h.end === pos
      }
      const want = node.kind === 'precededBy'
      return seen === want
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, said(node, 'look', () => `a position ${want ? '' : 'not '}after ${expectation(node.item)}`))
    }
    case 'capture': {
      const h = match(node.item, ctx, pos)
      if (!h) return null
      // Added to the item's own captures in place: copying them here made a capture cost
      // everything beneath it, at every level of nesting.
      const caps: Captures = h.caps ?? {}
      caps[node.name] = h.value
      const texts: Texts = h.texts ?? {}
      texts[node.name] = input.slice(h.start ?? pos, h.end)
      return {
        ...(h.start !== undefined ? { start: h.start } : {}),
        end: h.end,
        caps,
        texts,
        value: h.value,
      }
    }
    case 'describedAs': {
      // Failures inside are reported as the label, at this position.
      const before = ctx.farthest
      ctx.quiet++
      const h = match(node.item, ctx, pos)
      ctx.quiet--
      if (h) return h
      if (ctx.farthest === before) fail(ctx, pos, said(node, '', () => node.label))
      return null
    }
    case 'start':
      return pos === 0
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, wants(node))
    case 'end':
      return pos === input.length
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, wants(node))
    // A line break is \r\n, \n or \r, the same three `lineBreak` matches, and never the middle of
    // a \r\n: so a file's lines are the same whichever convention wrote it.
    case 'lineStart':
      return pos === 0 || input[pos - 1] === '\n' || (input[pos - 1] === '\r' && input[pos] !== '\n')
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, wants(node))
    case 'lineEnd':
      return pos === input.length || input[pos] === '\r' || (input[pos] === '\n' && input[pos - 1] !== '\r')
        ? { end: pos, caps: null, value: '' }
        : fail(ctx, pos, wants(node))
    case 'startAt': {
      const known = ctx.skips?.get(node)
      let found = -1
      if (known && pos >= known.from && (known.at < 0 || pos <= known.at)) found = known.at
      else {
        ctx.quiet++
        try {
          for (let at = pos; at <= input.length; at++) {
            step(ctx)
            if (match(node.item, ctx, at)) {
              found = at
              break
            }
          }
        } finally {
          ctx.quiet--
        }
        ;(ctx.skips ??= new Map()).set(node, { from: pos, at: found })
      }
      if (found < 0) return fail(ctx, input.length, wants(node.item))
      const start = node.after ? match(node.item, ctx, found)!.end : found
      return { start, end: start, caps: null, value: '' }
    }
    case 'until': {
      ctx.quiet++
      try {
        for (let at = pos; at <= input.length; at++) {
          step(ctx)
          if (match(node.item, ctx, at))
            return { end: at, caps: null, value: input.slice(pos, at) }
        }
      } finally {
        ctx.quiet--
      }
      return fail(ctx, input.length, wants(node.item))
    }
    case 'quoted': {
      const q = node.quote
      if (!hasText(ctx, q, pos)) return fail(ctx, pos, wants(node))
      let at = pos + q.length
      // The value is runs of the input between escapes: taken as slices, joined once at the end
      // (a character at a time made a string that cost many times its size until flattened).
      let from = at
      let parts: string[] | null = null
      const esc = node.escape
      while (at < input.length) {
        step(ctx)
        if (esc && esc !== 'double' && input.startsWith(esc, at)) {
          // An escape keeps the character after it literally; only the escape before a quote
          // or another escape is removed (`\"` → `"`, `\\` → `\`; `\n` stays `\n`).
          const next = input.slice(at + esc.length, at + esc.length + 1)
          ;(parts ??= []).push(input.slice(from, at), next === q[0] || next === esc[0] ? next : esc + next)
          at += esc.length + next.length
          from = at
          continue
        }
        if (input.startsWith(q, at)) {
          if (esc === 'double' && input.startsWith(q, at + q.length)) {
            ;(parts ??= []).push(input.slice(from, at), q)
            at += 2 * q.length
            from = at
            continue
          }
          const rest = input.slice(from, at)
          return { end: at + q.length, caps: null, value: parts ? parts.join('') + rest : rest }
        }
        at++
      }
      return fail(ctx, at, said(node, 'close', () => `a closing ${q}`))
    }
    case 'balanced': {
      const { open, close, quotes, escape } = node
      if (!hasText(ctx, open, pos)) return fail(ctx, pos, wants(node))
      let at = pos + open.length
      let depth = 1
      while (at < input.length) {
        step(ctx)
        const ch = input[at]!
        if (quotes.includes(ch)) {
          // Skip the quoted text whole, so a delimiter inside it does not count.
          at++
          while (at < input.length && input[at] !== ch) {
            step(ctx)
            at += escape && input.startsWith(escape, at) ? escape.length + 1 : 1
          }
          at++
          continue
        }
        if (input.startsWith(close, at)) {
          depth--
          at += close.length
          if (depth === 0)
            return {
              end: at,
              caps: null,
              value: input.slice(pos + open.length, at - close.length),
            }
          continue
        }
        if (input.startsWith(open, at)) {
          depth++
          at += open.length
          continue
        }
        at++
      }
      return fail(ctx, at, said(node, 'close', () => `a closing ${close}`))
    }
    case 'separatedBy': {
      const items: unknown[] = []
      let at = pos
      const first = match(node.item, ctx, at)
      if (first) {
        items.push(first.caps ?? first.value)
        at = first.end
        for (;;) { // charged: by match()
          const sep = match(node.separator, ctx, at)
          if (!sep) break
          const next = match(node.item, ctx, sep.end)
          // A trailing separator (`a, b,`, a file's last line break) is consumed when allowed.
          if (node.trailing && (!next || (next.end === sep.end && sep.end === input.length))) {
            at = sep.end
            break
          }
          if (!next) break // the separator is not consumed without an item after it
          items.push(next.caps ?? next.value)
          if (next.end === at) break
          at = next.end
        }
      }
      if (items.length < node.min) return null
      return { end: at, caps: null, value: items }
    }
    case 'columns': {
      const isBreak = (at: number) => at >= input.length || input[at] === '\n' || input[at] === '\r'
      if (isBreak(pos)) return fail(ctx, pos, wants(node)) // an empty line is not a row
      const row: Record<string, string> = {}
      const texts: Texts = {}
      let at = pos
      for (let i = 0; i < node.names.length; i++) {
        step(ctx) // one a column, whatever it holds: a line that ends early still visits each remaining column
        const name = node.names[i]!
        const from = at
        if (node.widths) {
          const stop = from + node.widths[i]!
          while (at < stop && !isBreak(at)) {
            step(ctx)
            at++
          }
          texts[name] = input.slice(from, at)
          row[name] = texts[name]!.trim()
        } else {
          const last = i === node.names.length - 1
          ctx.quiet++
          try {
            while (!isBreak(at) && !(!last && match(node.separator!, ctx, at))) {
              step(ctx)
              at++
            }
          } finally {
            ctx.quiet--
          }
          texts[name] = row[name] = input.slice(from, at)
          if (!last) {
            const sep = match(node.separator!, ctx, at)
            if (!sep) return fail(ctx, at, said(node, i, () => `${said(node.separator!, 'brief', () => brief(node.separator!))} before ${node.names[i + 1]}`))
            at = sep.end
          }
        }
      }
      return { end: at, caps: null, value: row }
    }
    case 'indentedBlock': {
      // Only at the end of a line: the block is the lines AFTER this one.
      const lineBreakAt = (at: number) =>
        input.startsWith('\r\n', at) ? 2 : input[at] === '\n' || input[at] === '\r' ? 1 : 0
      if (!lineBreakAt(pos) || (input[pos] === '\n' && input[pos - 1] === '\r'))
        return fail(ctx, pos, wants(node))
      let lineStart = pos
      while (lineStart > 0 && input[lineStart - 1] !== '\n' && input[lineStart - 1] !== '\r') {
        step(ctx)
        lineStart--
      }
      const indentOf = (from: number, to: number) => {
        let at = from
        while (at < to && (input[at] === ' ' || input[at] === '\t')) at++ // charged: within a line already paid for
        return at
      }
      const head = input.slice(lineStart, indentOf(lineStart, pos))
      // Deeper means: this line's indentation starts with the header's and is longer. Tabs and
      // spaces mixed so that neither is a prefix of the other are not deeper: the block ends.
      const lines: [number, number][] = []
      let blanks: [number, number][] = []
      let end = -1
      for (let at = pos; at < input.length; ) {
        step(ctx) // every line, blank ones too: a run of empty lines is work
        const br = lineBreakAt(at)
        if (!br) break
        const from = at + br
        let to = from
        while (to < input.length && input[to] !== '\n' && input[to] !== '\r') {
          step(ctx)
          to++
        }
        const text = indentOf(from, to)
        at = to
        if (text === to) {
          blanks.push([from, to]) // blank: in the block only if a deeper line follows
          continue
        }
        const indent = input.slice(from, text)
        if (!(indent.length > head.length && indent.startsWith(head))) break
        for (const b of blanks) lines.push(b) // charged: each blank line was paid for; not a spread: a million blank lines would overflow the stack
        lines.push([from, to])
        blanks = []
        end = to
      }
      if (end < 0) return fail(ctx, pos, wants(node))
      // The value is the lines with their common indentation removed, so it can be parsed again.
      const texts = lines.map(([a, b]) => input.slice(a, b))
      let common: string | null = null
      for (const t of texts) { // charged: the lines were paid for as they were read
        if (!t.trim()) continue
        const indent = t.slice(0, t.length - t.trimStart().length)
        if (common === null) common = indent
        else {
          let k = 0
          while (k < common.length && k < indent.length && common[k] === indent[k]) k++ // charged: as above
          common = common.slice(0, k)
        }
      }
      const cut = (common ?? '').length
      return { end, caps: null, value: texts.map((t) => (t.trim() ? t.slice(cut) : '')).join('\n') }
    }
    case 'number':
    case 'integer': {
      // JSON's grammar: -? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?
      // Each character is charged as it is read, so a long run of digits stops at the budget
      // (charged after the scan, 5M digits were read under a budget of 1,000 steps).
      let at = pos
      if (input[at] === '-') {
        step(ctx)
        at++
      }
      const intStart = at
      if (input[at] === '0') {
        step(ctx)
        at++
      } else
        while (at < input.length && isDigit(input.charCodeAt(at))) {
          step(ctx)
          at++
        }
      if (at === intStart) return fail(ctx, pos, wants(node))
      if (node.kind === 'number') {
        if (input[at] === '.' && isDigit(input.charCodeAt(at + 1))) {
          step(ctx)
          at++
          while (isDigit(input.charCodeAt(at))) {
            step(ctx)
            at++
          }
        }
        if (input[at] === 'e' || input[at] === 'E') {
          let e = at + 1
          if (input[e] === '+' || input[e] === '-') e++
          if (isDigit(input.charCodeAt(e))) {
            step(ctx, e - at) // the e and its sign, now that an exponent follows
            while (isDigit(input.charCodeAt(e))) {
              step(ctx)
              e++
            }
            at = e
          }
        }
      }
      const text = input.slice(pos, at)
      return { end: at, caps: null, value: Number(text) }
    }
  }
}
