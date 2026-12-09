/**
 * The one door a pattern comes in by.
 *
 * `fromJSON`, `new Pattern(node)`, the builder and the regex translator all hand what they have
 * to `admit`, which checks every field against the closed set of node kinds (`nodes.ts`) and the
 * limits (`LIMITS`), and builds the pattern's nodes itself from what it read. Nothing passed in
 * is kept, so a field of the wrong type cannot reach the engine. Only constants written in this
 * package's source are sealed without being read (`adopt`).
 *
 * Each value is read ONCE, checked, and the checked copy is what is kept: an object that answers
 * two reads differently (a proxy, a getter) cannot show the check one thing and the engine another.
 *
 * Admission is the part of a call no step budget covers, so it is kept LINEAR in what it is given:
 * an object used in several places is admitted once (and a cycle is refused), depth is capped,
 * and no message quotes more than a little of the input.
 */
import type { Node, Ranges } from './nodes'
import { KINDS, LIMITS, RANGE_TEXT, children, counted, fixedWidth, heightOf, metaOf, ownText, sealedMeta, sizeOf, textOf } from './nodes'
import { normalize, isIdentifier, rangeTable, TABLE_FROM } from './chars'
import { PatternError } from './error'

/** Whether this library made or validated `node`: frozen, well-formed, within the limits. */
const isAdmitted = (node: unknown): node is Node => sealedMeta(node) !== undefined

/** Freeze a node and the arrays it owns (its children are done already), and record that. */
function seal<T extends Node>(node: T): T {
  const m = metaOf(node) // its record, attached while the node can still take one
  if (node.kind === 'chars') for (const pair of node.ranges) Object.freeze(pair)
  for (const v of Object.values(node)) if (Array.isArray(v)) Object.freeze(v)
  Object.freeze(node)
  m.sealed = true
  // Measured now, in one pass: its children were sealed, and so measured, before it.
  if (m.height === undefined || m.size === undefined || m.text === undefined) {
    counted.heights++
    let height = 1
    let size = 1
    let text = ownText(node)
    for (const child of children(node)) {
      const c = metaOf(child)
      height = Math.max(height, 1 + (c.height ?? heightOf(child)))
      size = Math.min(size + (c.size ?? sizeOf(child)), Number.MAX_SAFE_INTEGER)
      text = Math.min(text + (c.text ?? textOf(child)), Number.MAX_SAFE_INTEGER)
    }
    m.height = height
    m.size = size
    m.text = text
  }
  // A long character class gets its table now, so that no run has to build it.
  if (node.kind === 'chars' && node.ranges.length >= TABLE_FROM) m.table = rangeTable(node.ranges)
  return node
}

/** Steps `admitAll` returned, as one sequence: each is sealed already, so only the sequence is. */
export function sequenceOf(items: Node[]): Node {
  return seal<Node>({ kind: 'sequence', items })
}

/**
 * Seal a CONSTANT written in this package's source (a noun, the word boundary), children first.
 * Its fields are NOT read or checked, so nothing a caller supplies may ever come here: a test
 * lists every call.
 */
export function adopt<T extends Node>(node: T): T {
  if (isAdmitted(node)) return node
  for (const child of children(node)) adopt(child)
  return seal(node)
}

const VISITING = Symbol('visiting')
type Seen = Map<object, Node | typeof VISITING>

/** Validate `json` as a pattern node and return the node made from it. Throws `PatternError` with the path. */
export function admit(json: unknown): Node {
  return written(node(json, '$', 0, new Map()), '$')
}

/** A piece used in two places is written twice: the pattern written out must fit too. */
function written(n: Node, at: string): Node {
  if (sizeOf(n) > LIMITS.size)
    throw new PatternError(`${at}: written out, this pattern is more than ${LIMITS.size} nodes (a piece used in two places counts twice)`)
  if (textOf(n) > LIMITS.text)
    throw new PatternError(`${at}: written out, this pattern holds more than ${LIMITS.text} characters of text (a piece used in two places counts twice)`)
  return n
}

/**
 * `admit` for a list of steps, as ONE reading: an object used in several steps is admitted once
 * (each step on its own read it again, so the same piece 20,000 times cost 20,000 readings).
 * Nodes of the library's own are taken as they are.
 */
export function admitAll(steps: readonly unknown[]): Node[] {
  const seen: Seen = new Map()
  // One pass, each step read once: a list with a length and nothing in it stops at its first item.
  const count = steps.length
  const out: Node[] = []
  for (let i = 0; i < count; i++) {
    const step = steps[i]
    // One of ours that fits is taken as it is, without a path being written for it: the builder
    // hands back every step so far each time it adds one.
    const known = sealedMeta(step) // sealed, so measured: `seal` does both
    if (known && known.height! - 1 <= LIMITS.depth && known.size! <= LIMITS.size && known.text! <= LIMITS.text) {
      out.push(step as Node)
      continue
    }
    const at = count === 1 ? '$' : `$[${i}]`
    out.push(written(node(step, at, 0, seen), at))
  }
  return out
}

/** A value shown in a message, never at length. */
const shown = (v: unknown): string =>
  typeof v === 'string' ? JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v) : v === null ? 'null' : typeof v

function node(x: unknown, at: string, depth: number, seen: Seen): Node {
  if (depth > LIMITS.depth) throw new PatternError(`${at}: nested deeper than ${LIMITS.depth}`)
  if (!x || typeof x !== 'object' || Array.isArray(x))
    throw new PatternError(`${at}: expected a pattern node (an object)`)
  // One of ours already: validated when it was made, and frozen since.
  if (isAdmitted(x)) return fits(x, at, depth)
  const before = seen.get(x)
  if (before === VISITING) throw new PatternError(`${at}: a pattern cannot contain itself`)
  // The same object in a second place: admitted once, however many places use it.
  if (before) return fits(before, at, depth)
  // Stop reading once there are more objects than a pattern may have nodes.
  if (seen.size >= LIMITS.size) throw new PatternError(`${at}: more than ${LIMITS.size} nodes`)
  seen.set(x, VISITING)
  const made = seal(read(x as Record<string, unknown>, at, depth, seen))
  seen.set(x, made)
  return made
}

/** A node admitted elsewhere, used at this depth: it must still fit. */
function fits(n: Node, at: string, depth: number): Node {
  if (depth + heightOf(n) - 1 > LIMITS.depth) throw new PatternError(`${at}: nested deeper than ${LIMITS.depth}`)
  return n
}

function read(o: Record<string, unknown>, at: string, depth: number, seen: Seen): Node {
  counted.nodesRead++
  const kind = o.kind
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind))
    throw new PatternError(`${at}.kind: unknown kind ${shown(kind)}`)
  const str = (k: string, opt = false): string | undefined => {
    const v = o[k]
    if (v === undefined && opt) return undefined
    if (typeof v !== 'string') throw new PatternError(`${at}.${k}: expected a string`)
    return v
  }
  const int = (k: string, nullable = false): number | null => {
    const v = o[k]
    if (v === null && nullable) return null
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0)
      throw new PatternError(`${at}.${k}: expected a whole number ≥ 0${nullable ? ', or null for no limit' : ''}`)
    return v
  }
  const optionalInt = (k: string): number => {
    const v = o[k]
    if (v === undefined) return 0
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0)
      throw new PatternError(`${at}.${k}: expected a whole number ≥ 0`)
    return v
  }
  // A delimiter is short, so testing it at a position is a bounded amount of work (LIMITS).
  const short = (k: string, v: string) => {
    if (v.length > LIMITS.delimiter)
      throw new PatternError(`${at}.${k}: ${v.length} UTF-16 units; a delimiter is at most ${LIMITS.delimiter}`)
    return v
  }
  const named = (where: string, v: string) => {
    if (v.length > LIMITS.name) throw new PatternError(`${where}: a name is at most ${LIMITS.name} characters`)
    return v
  }
  // A flag is true, or it is off (false, null or absent). Anything else is refused. 0.1.0 had two
  // answers for `caseless: 1`: `new Pattern` took any truthy value as on, and `fromJSON` dropped
  // whatever was not `true`. Either one, kept quietly, changes what someone's pattern matches.
  const flag = (k: string): boolean => {
    const v = o[k]
    if (v === true) return true
    if (v === false || v === null || v === undefined) return false
    throw new PatternError(`${at}.${k}: expected true or false, got ${shown(v)}`)
  }
  const child = (k: string) => node(o[k], `${at}.${k}`, depth + 1, seen)
  const list = (k: string, min: number) => {
    const given = o[k]
    const n = Array.isArray(given) ? given.length : -1
    if (n < min) throw new PatternError(`${at}.${k}: expected a list of at least ${min} nodes`)
    // One pass, each item read once and checked as it is read: a list with a length and nothing
    // in it is refused at its first item, not after being copied.
    const out: Node[] = []
    for (let i = 0; i < n; i++) out.push(node((given as unknown[])[i], `${at}.${k}[${i}]`, depth + 1, seen))
    return out
  }
  switch (kind) {
    case 'literal': {
      const text = str('text')!
      if (!text) throw new PatternError(`${at}.text: empty`)
      return flag('caseless') ? { kind, text, caseless: true } : { kind, text }
    }
    case 'chars': {
      const givenRanges = o.ranges
      const count = Array.isArray(givenRanges) ? givenRanges.length : 0
      if (count === 0) throw new PatternError(`${at}.ranges: expected a non-empty list of [from, to] pairs`)
      // refused before they are read: more ranges than a whole pattern may hold as text
      if (count * RANGE_TEXT > LIMITS.text) throw new PatternError(`${at}.ranges: ${count} ranges, and a pattern holds at most ${LIMITS.text / RANGE_TEXT}`)
      const code = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0x10ffff
      const ranges: Ranges = []
      for (let i = 0; i < count; i++) {
        const pair = (givenRanges as unknown[])[i]
        const two = Array.isArray(pair) && pair.length === 2
        const from: unknown = two ? pair[0] : undefined
        const to: unknown = two ? pair[1] : undefined
        if (!two || !code(from) || !code(to)) throw new PatternError(`${at}.ranges[${i}]: expected [from, to] code points`)
        // A pair written backwards. 0.1.0 had two answers: `new Pattern` kept it, and it matched
        // nothing; `fromJSON` turned it round. It is a mistake in what wrote it: say so.
        if (from > to) throw new PatternError(`${at}.ranges[${i}]: from (${from}) is after to (${to})`)
        ranges.push([from, to])
      }
      const l = str('label', true)
      const plural = str('plural', true)
      return {
        kind,
        ranges: normalize(ranges),
        ...(flag('negated') ? { negated: true } : {}),
        ...(l !== undefined ? { label: l } : {}),
        ...(plural !== undefined ? { plural } : {}),
      }
    }
    case 'sequence':
      return { kind, items: list('items', 1) }
    case 'oneOf':
      return { kind, options: list('options', 2) }
    case 'repeat': {
      const min = int('min')!
      const max = int('max', true)
      if (max !== null && max < min) throw new PatternError(`${at}: max is below min`)
      return { kind, item: child('item'), min, max }
    }
    case 'followedBy':
    case 'notFollowedBy':
    case 'until':
      return { kind, item: child('item') }
    case 'precededBy':
    case 'notPrecededBy': {
      // Hostile JSON must not get a look-behind that scans: it looks back a set distance or not at all.
      const item = child('item')
      if (fixedWidth(item) === null)
        throw new PatternError(`${at}.item: a look-behind must always match the same number of characters (it looks back a set distance), and this one varies`)
      return { kind, item }
    }
    case 'startAt': {
      const after = flag('after')
      const item = child('item')
      return after ? { kind, item, after: true } : { kind, item }
    }
    case 'capture': {
      const name = str('name')!
      if (!isIdentifier(name)) throw new PatternError(`${at}.name: not an identifier (or __proto__)`)
      return { kind, name: named(`${at}.name`, name), item: child('item') }
    }
    case 'describedAs':
      return { kind, label: str('label')!, item: child('item') }
    case 'quoted': {
      const quote = str('quote')!
      if (!quote) throw new PatternError(`${at}.quote: empty`)
      short('quote', quote)
      const e = o.escape
      if (!(e === null || e === undefined || typeof e === 'string'))
        throw new PatternError(`${at}.escape: expected a string, 'double' or null`)
      if (typeof e === 'string' && e !== 'double') short('escape', e)
      return { kind, quote, escape: (e as string | null | undefined) ?? null }
    }
    case 'balanced': {
      const open = short('open', str('open')!)
      const close = short('close', str('close')!)
      if (!open || !close || open === close)
        throw new PatternError(`${at}: open and close must be different, non-empty strings`)
      const e = o.escape
      if (!(e === null || e === undefined || typeof e === 'string'))
        throw new PatternError(`${at}.escape: expected a string or null`)
      if (typeof e === 'string') short('escape', e)
      const quotes = str('quotes', true) ?? ''
      if (quotes.length > LIMITS.quotes)
        throw new PatternError(`${at}.quotes: at most ${LIMITS.quotes} quote characters`)
      return { kind, open, close, quotes, escape: (e as string | null | undefined) ?? null }
    }
    case 'separatedBy':
      return {
        kind,
        item: child('item'),
        separator: child('separator'),
        min: optionalInt('min'),
        ...(flag('trailing') ? { trailing: true } : {}),
      }
    case 'columns': {
      const givenNames = o.names
      const nameCount = Array.isArray(givenNames) ? givenNames.length : 0
      if (nameCount === 0) throw new PatternError(`${at}.names: expected a list of identifiers`)
      const names: string[] = []
      const taken = new Set<string>()
      for (let i = 0; i < nameCount; i++) {
        const n: unknown = (givenNames as unknown[])[i]
        if (typeof n !== 'string' || !isIdentifier(n)) throw new PatternError(`${at}.names: expected a list of identifiers`)
        named(`${at}.names`, n)
        if (taken.has(n)) throw new PatternError(`${at}.names: a name appears twice`)
        taken.add(n)
        names.push(n)
      }
      const givenWidths = o.widths
      const separator = o.separator
      const hasWidths = Array.isArray(givenWidths)
      const hasSeparator = separator !== null && separator !== undefined
      if (hasWidths === hasSeparator) throw new PatternError(`${at}: give widths or a separator, not both or neither`)
      let widths: number[] | null = null
      if (hasWidths) {
        if (givenWidths.length !== names.length) throw new PatternError(`${at}.widths: expected one whole number > 0 per name`)
        widths = []
        for (let i = 0; i < names.length; i++) {
          const w: unknown = givenWidths[i]
          if (typeof w !== 'number' || !Number.isInteger(w) || w <= 0) throw new PatternError(`${at}.widths: expected one whole number > 0 per name`)
          widths.push(w)
        }
      }
      return {
        kind,
        names,
        widths,
        separator: hasSeparator ? node(separator, `${at}.separator`, depth + 1, seen) : null,
      }
    }
    default:
      // anyChar, start, end, lineStart, lineEnd, indentedBlock, number, integer: no fields.
      return { kind } as Node
  }
}
