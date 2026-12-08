/**
 * The one door a pattern comes in by.
 *
 * `fromJSON` and `new Pattern(node)` both hand what they were given to `admit`, which checks
 * every field against the closed set of node kinds (`nodes.ts`) and the limits (`LIMITS`), and
 * builds the pattern's nodes itself from what it read. Nothing the caller passed is kept, so a
 * field of the wrong type cannot reach the engine. The builder's own nodes are `adopt`ed instead:
 * they are made by this library, so they are frozen and recorded, not re-read.
 *
 * Each value is read ONCE, checked, and the checked copy is what is kept: an object that answers
 * two reads differently (a proxy, a getter) cannot show the check one thing and the engine another.
 *
 * Admission is the part of a call no step budget covers, so it is kept LINEAR in what it is given:
 * an object used in several places is admitted once (and a cycle is refused), depth is capped,
 * and no message quotes more than a little of the input.
 */
import type { Node, Ranges } from './nodes'
import { KINDS, LIMITS, children, counted, fixedWidth, heightOf } from './nodes'
import { normalize, isIdentifier } from './chars'
import { PatternError } from './error'

/** Nodes this library made or validated: frozen, well-formed, within the limits. */
const admitted = new WeakSet<Node>()
export const isAdmitted = (node: unknown): node is Node =>
  typeof node === 'object' && node !== null && admitted.has(node as Node)

/** Freeze a node and the arrays it owns (its children are done already). */
function seal<T extends Node>(node: T): T {
  for (const v of Object.values(node))
    if (Array.isArray(v) && !Object.isFrozen(v)) {
      for (const x of v) if (Array.isArray(x)) Object.freeze(x) // a range pair
      Object.freeze(v)
    }
  Object.freeze(node)
  admitted.add(node)
  heightOf(node) // measured now, while its children are a step away
  return node
}

/**
 * Take a node this library built (the builder, the regex translator): freeze it, record it. Its
 * fields are NOT re-read: only code in this package may call this.
 */
export function adopt<T extends Node>(node: T): T {
  if (admitted.has(node)) return node
  for (const child of children(node)) adopt(child)
  return seal(node)
}

const VISITING = Symbol('visiting')
type Seen = Map<object, Node | typeof VISITING>

/** Validate `json` as a pattern node and return the node made from it. Throws `PatternError` with the path. */
export function admit(json: unknown): Node {
  return node(json, '$', 0, new Map())
}

/**
 * `admit` for a list of steps, as ONE reading: an object used in several steps is admitted once
 * (each step on its own read it again, so the same piece 20,000 times cost 20,000 readings).
 * Nodes of the library's own are taken as they are.
 */
export function admitAll(steps: readonly unknown[]): Node[] {
  const seen: Seen = new Map()
  return steps.map((step, i) => node(step, steps.length === 1 ? '$' : `$[${i}]`, 0, seen))
}

/** A value shown in a message, never at length. */
const shown = (v: unknown): string =>
  typeof v === 'string' ? JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v) : v === null ? 'null' : typeof v

function node(x: unknown, at: string, depth: number, seen: Seen): Node {
  if (depth > LIMITS.depth) throw new PatternError(`${at}: nested deeper than ${LIMITS.depth}`)
  if (!x || typeof x !== 'object' || Array.isArray(x))
    throw new PatternError(`${at}: expected a pattern node (an object)`)
  // One of ours already: validated when it was made, and frozen since.
  if (admitted.has(x as Node)) return fits(x as Node, at, depth)
  const before = seen.get(x)
  if (before === VISITING) throw new PatternError(`${at}: a pattern cannot contain itself`)
  // The same object in a second place: admitted once, however many places use it.
  if (before) return fits(before, at, depth)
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
      throw new PatternError(`${at}.${k}: expected a whole number ≥ 0`)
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
  const child = (k: string) => node(o[k], `${at}.${k}`, depth + 1, seen)
  const list = (k: string, min: number) => {
    const given = o[k]
    const v: unknown[] | null = Array.isArray(given) ? [...given] : null
    if (!v || v.length < min)
      throw new PatternError(`${at}.${k}: expected a list of at least ${min} nodes`)
    return v.map((c, i) => node(c, `${at}.${k}[${i}]`, depth + 1, seen))
  }
  switch (kind) {
    case 'literal': {
      const text = str('text')!
      if (!text) throw new PatternError(`${at}.text: empty`)
      return o.caseless === true ? { kind, text, caseless: true } : { kind, text }
    }
    case 'chars': {
      const givenRanges = o.ranges
      const r: unknown[] | null = Array.isArray(givenRanges) ? [...givenRanges] : null
      if (!r || r.length === 0)
        throw new PatternError(`${at}.ranges: expected a non-empty list of [from, to] pairs`)
      const code = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0x10ffff
      const ranges: Ranges = r.map((given, i) => {
        const pair: unknown[] | null = Array.isArray(given) ? [...given] : null
        const from = pair?.[0]
        const to = pair?.[1]
        if (!pair || pair.length !== 2 || !code(from) || !code(to))
          throw new PatternError(`${at}.ranges[${i}]: expected [from, to] code points`)
        return [from, to]
      })
      const l = str('label', true)
      const plural = str('plural', true)
      return {
        kind,
        ranges: normalize(ranges),
        ...(o.negated === true ? { negated: true } : {}),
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
    case 'startAt':
      return o.after === true ? { kind, item: child('item'), after: true } : { kind, item: child('item') }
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
        ...(o.trailing === true ? { trailing: true } : {}),
      }
    case 'columns': {
      const givenNames = o.names
      const names: unknown[] | null = Array.isArray(givenNames) ? [...givenNames] : null
      if (!names || !names.length || !names.every((n): n is string => typeof n === 'string' && isIdentifier(n)))
        throw new PatternError(`${at}.names: expected a list of identifiers`)
      for (const n of names) named(`${at}.names`, n)
      if (new Set(names).size !== names.length) throw new PatternError(`${at}.names: a name appears twice`)
      const givenWidths = o.widths
      const widths: unknown[] | null = Array.isArray(givenWidths) ? [...givenWidths] : null
      const separator = o.separator
      const hasSeparator = separator !== null && separator !== undefined
      if ((widths !== null) === hasSeparator) throw new PatternError(`${at}: give widths or a separator, not both or neither`)
      if (widths && (widths.length !== names.length || !widths.every((n): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0)))
        throw new PatternError(`${at}.widths: expected one whole number > 0 per name`)
      return {
        kind,
        names,
        widths: widths as number[] | null,
        separator: hasSeparator ? node(separator, `${at}.separator`, depth + 1, seen) : null,
      }
    }
    default:
      // anyChar, start, end, lineStart, lineEnd, indentedBlock, number, integer: no fields.
      return { kind } as Node
  }
}
