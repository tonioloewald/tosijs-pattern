/**
 * Reading a pattern back from JSON, which may come from someone you do not trust.
 *
 * Every field is checked against the closed set of node kinds (`nodes.ts`); anything else is
 * refused with the path to it. Depth is capped, so hostile JSON cannot exhaust the stack here
 * or in the engine. What comes back is a `Pattern` built only from validated data.
 */
import type { Node, Ranges } from './nodes'
import { KINDS, LIMITS, fixedWidth } from './nodes'
import { normalize, isIdentifier } from './chars'
import { Pattern, PatternError } from './pattern'

export const MAX_DEPTH = 200

export function fromJSON(json: unknown): Pattern {
  return new Pattern(node(json, '$', 0))
}

function node(x: unknown, at: string, depth: number): Node {
  if (depth > MAX_DEPTH) throw new PatternError(`${at}: nested deeper than ${MAX_DEPTH}`)
  if (!x || typeof x !== 'object' || Array.isArray(x))
    throw new PatternError(`${at}: expected a pattern node (an object)`)
  const o = x as Record<string, unknown>
  const kind = o.kind
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind))
    throw new PatternError(`${at}.kind: unknown kind ${JSON.stringify(kind)}`)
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
  const child = (k: string) => node(o[k], `${at}.${k}`, depth + 1)
  const list = (k: string, min: number) => {
    const v = o[k]
    if (!Array.isArray(v) || v.length < min)
      throw new PatternError(`${at}.${k}: expected a list of at least ${min} nodes`)
    return v.map((c, i) => node(c, `${at}.${k}[${i}]`, depth + 1))
  }
  switch (kind) {
    case 'literal': {
      const text = str('text')!
      if (!text) throw new PatternError(`${at}.text: empty`)
      return o.caseless === true ? { kind, text, caseless: true } : { kind, text }
    }
    case 'chars': {
      const r = o.ranges
      if (!Array.isArray(r) || r.length === 0)
        throw new PatternError(`${at}.ranges: expected a non-empty list of [from, to] pairs`)
      const ranges: Ranges = r.map((pair, i) => {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !pair.every((n) => Number.isInteger(n) && n >= 0 && n <= 0x10ffff)
        )
          throw new PatternError(`${at}.ranges[${i}]: expected [from, to] code points`)
        return [pair[0], pair[1]] as [number, number]
      })
      const label = str('label', true)
      const plural = str('plural', true)
      return {
        kind,
        ranges: normalize(ranges),
        ...(o.negated === true ? { negated: true } : {}),
        ...(label !== undefined ? { label } : {}),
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
      if (!isIdentifier(name))
        throw new PatternError(`${at}.name: not an identifier (or __proto__)`)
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
      return {
        kind,
        open,
        close,
        quotes,
        escape: (e as string | null | undefined) ?? null,
      }
    }
    case 'separatedBy':
      return {
        kind,
        item: child('item'),
        separator: child('separator'),
        min: o.min === undefined ? 0 : int('min')!,
        ...(o.trailing === true ? { trailing: true } : {}),
      }
    case 'columns': {
      const names = o.names
      if (!Array.isArray(names) || !names.length || !names.every((n) => typeof n === 'string' && isIdentifier(n)))
        throw new PatternError(`${at}.names: expected a list of identifiers`)
      for (const n of names as string[]) named(`${at}.names`, n)
      if (new Set(names).size !== names.length) throw new PatternError(`${at}.names: a name appears twice`)
      const w = o.widths
      const hasWidths = Array.isArray(w)
      const hasSeparator = o.separator !== null && o.separator !== undefined
      if (hasWidths === hasSeparator) throw new PatternError(`${at}: give widths or a separator, not both or neither`)
      if (hasWidths && (w.length !== names.length || !w.every((n) => Number.isInteger(n) && n > 0)))
        throw new PatternError(`${at}.widths: expected one whole number > 0 per name`)
      return {
        kind,
        names: [...names] as string[],
        widths: hasWidths ? ([...w] as number[]) : null,
        separator: hasSeparator ? child('separator') : null,
      }
    }
    default:
      // anyChar, start, end, lineStart, lineEnd, indentedBlock, number, integer: no fields.
      return { kind } as Node
  }
}
