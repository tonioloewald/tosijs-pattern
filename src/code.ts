/**
 * A pattern as the CHAIN that builds it: `toCode()`. Where `describe()` reads a pattern aloud,
 * this writes it down as code you can paste, so a translated regex comes back as something to
 * read and keep:
 *
 *   fromRegex(/^\d{3}-\d{4}$/).toCode()
 *   → "pattern.start().digits(3).text('-').digits(4).end()"
 *
 * Running the code gives the same pattern (a test holds every case to that).
 */
import { counted, glue, type Node, type Ranges } from './nodes'
import { MAX_RANGE_STRING, sameRanges, parseRangeString } from './chars'

type Named = 'digit' | 'hexDigit' | 'letter' | 'lowercaseLetter' | 'uppercaseLetter' | 'wordChar' | 'whitespace' | 'blank' | 'anyChar' | 'lineBreak'

/** Singular and plural method names; `whitespace` is a mass noun, so it has only the plural. */
const NAMES: Record<Named, [string | null, string]> = {
  digit: ['digit', 'digits'],
  hexDigit: ['hexDigit', 'hexDigits'],
  letter: ['letter', 'letters'],
  lowercaseLetter: ['lowercaseLetter', 'lowercaseLetters'],
  uppercaseLetter: ['uppercaseLetter', 'uppercaseLetters'],
  wordChar: ['wordChar', 'wordChars'],
  whitespace: [null, 'whitespace'],
  blank: ['blank', 'blanks'],
  anyChar: ['anyChar', 'anyChars'],
  lineBreak: ['lineBreak', 'lineBreaks'],
}

export function toCode(node: Node, nouns: Record<Named, Node>, pieces: Record<string, Node> = {}): string {
  /** A named piece built from other nodes (`restOfLine`), recognised by its exact shape. */
  const piece = (n: Node) => Object.keys(pieces).find((k) => same(pieces[k], n))
  const named = (n: Node): Named | null => {
    for (const k of Object.keys(NAMES) as Named[]) {
      const m = nouns[k]
      if (n.kind === 'chars' && m.kind === 'chars') {
        if (!n.negated && sameRanges(n.ranges, m.ranges)) return k
      } else if (n.kind === m.kind && same(m, n)) return k
    }
    return null
  }

  const code = (n: Node): string => 'pattern' + (n.kind === 'sequence' ? glue(n.items.map(step), '') : step(n))
  const arg = (n: Node): string => (n.kind === 'literal' && !n.caseless ? quote(n.text) : code(n))

  /** How many, as the plural methods take it: none is one or more, `(n)` exactly, `(m, n)`. */
  const counts = (min: number, max: number | null) =>
    max === null ? (min === 1 ? '' : `${min}, Infinity`) : min === max ? `${min}` : `${min}, ${max}`

  /** The plural method for a repeated item, if it has one: `digits`, `charsIn('a-f')`. */
  const plural = (item: Node, min: number, max: number | null): string | null => {
    const k = named(item)
    const how = counts(min, max)
    if (k) return `.${NAMES[k][1]}(${how})`
    if (item.kind === 'chars') {
      const sep = how ? `, ${how}` : ''
      return `.${item.negated ? 'charsNotIn' : 'charsIn'}(${quote(specOf(item))}${sep})`
    }
    return null
  }

  function step(n: Node): string {
    switch (n.kind) {
      case 'literal':
        return n.caseless ? `.anyCase(${quote(n.text)})` : `.text(${quote(n.text)})`
      case 'chars':
      case 'anyChar': {
        const k = named(n)
        if (k) return NAMES[k][0] ? `.${NAMES[k][0]}()` : `.${NAMES[k][1]}(1)`
        if (n.kind === 'anyChar') return '.anyChar()'
        return `.${n.negated ? 'charNotIn' : 'charIn'}(${quote(specOf(n))})`
      }
      case 'sequence':
        return `.group(${code(n)})`
      case 'oneOf':
        return `.oneOf(${glue(n.options.map(arg), ', ')})`
      case 'repeat': {
        const { item, min, max } = n
        if (min >= 1 || (min === 0 && max !== null && max > 1)) {
          const p = plural(item, min, max)
          if (p) return p
        }
        if (min === 0 && max === 1) return `.optional(${arg(item)})`
        if (min === 0 && max === null) {
          // `\s*` reads best as "optionally whitespace": the same match, since nothing gives back.
          const p = plural(item, 1, null)
          return p ? `.optional(pattern${p})` : `.zeroOrMore(${arg(item)})`
        }
        if (min === 1 && max === null) return `.oneOrMore(${arg(item)})`
        return `.repeat(${arg(item)}, ${counts(min, max) || '1, Infinity'})`
      }
      case 'followedBy':
        return `.ifFollowedBy(${arg(n.item)})`
      case 'notFollowedBy':
        return `.ifNotFollowedBy(${arg(n.item)})`
      case 'precededBy':
        return `.ifPrecededBy(${arg(n.item)})`
      case 'notPrecededBy':
        return `.ifNotPrecededBy(${arg(n.item)})`
      case 'capture':
        return (n.item.kind === 'sequence' ? `.group(${code(n.item)})` : step(n.item)) + `.as(${quote(n.name)})`
      case 'describedAs': {
        const p = piece(n)
        if (p) return `.${p}()`
        const k = named(n)
        if (k) return `.${NAMES[k][0]}()`
        return `.group(${code(n.item)}.describedAs(${quote(n.label)}))`
      }
      case 'start':
      case 'end':
      case 'lineStart':
      case 'lineEnd':
      case 'indentedBlock':
      case 'number':
      case 'integer':
        return `.${n.kind}()`
      case 'until':
        return `.until(${arg(n.item)})`
      case 'startAt':
        return `.${n.after ? 'startAfter' : 'startAt'}(${arg(n.item)})`
      case 'quoted':
        return `.quoted(${quote(n.quote)}${n.escape ? `, { escape: ${quote(n.escape)} }` : ''})`
      case 'balanced': {
        const opts = [
          n.quotes ? `quotes: ${quote(n.quotes)}` : '',
          // `quotes` implies a backslash escape; say it only when it differs.
          n.escape !== null && n.escape !== (n.quotes ? '\\' : null) ? `escape: ${quote(n.escape)}` : '',
        ].filter(Boolean)
        return `.balanced(${quote(n.open)}, ${quote(n.close)}${opts.length ? `, { ${opts.join(', ')} }` : ''})`
      }
      case 'separatedBy':
        if (n.trailing && !n.min && named(n.separator) === 'lineBreak')
          return piece(n.item) === 'restOfLine' ? '.lines()' : `.lines(${arg(n.item)})`
        return `.listOf(${arg(n.item)}, { separatedBy: ${arg(n.separator)}${n.min ? `, atLeast: ${n.min}` : ''}${n.trailing ? ', trailing: true' : ''} })`
      case 'columns':
        return n.widths
          ? `.columns([${n.names.map((k, i) => `{ name: ${quote(k)}, width: ${n.widths![i]} }`).join(', ')}])`
          : `.columns([${n.names.map(quote).join(', ')}], { separatedBy: ${arg(n.separator!)} })`
    }
  }

  // At the top, a describedAs is a whole-pattern label: `….describedAs('an id')`, not a group.
  if (node.kind === 'describedAs' && !named(node) && !piece(node)) return `${code(node.item)}.describedAs(${quote(node.label)})`
  return code(node)
}

/**
 * Whether two nodes are the same shape: the same fields in the same order with the same values,
 * all the way down. It stops at the first difference, so comparing a large node with a small
 * known piece costs what the small one is. (This was two `JSON.stringify`s compared: the whole
 * of a labelled piece written out three times at every label, so 199 labels around 900,000
 * nodes took `toCode()` over half a minute.)
 */
function same(a: unknown, b: unknown): boolean {
  counted.compared++
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false
    return true
  }
  const keys = Object.keys(a)
  const others = Object.keys(b)
  if (keys.length !== others.length) return false
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    if (k !== others[i] || !same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

/** The code units of the hexadecimal digits. */
const HEX = '0123456789abcdef'
/** How many code units are gathered before they are made into a string. */
const CHUNK = 8192
let scratch: Uint16Array | undefined
/** A run of ordinary characters this long is taken as a slice of the text, not unit by unit. */
const LONG_RUN = 256

/**
 * A JavaScript single-quoted string.
 *
 * Text with nothing to escape is returned around the text itself. Otherwise the code units are
 * written into a buffer and made into strings a chunk at a time: text that needs escaping
 * throughout (sixteen million apostrophes) cost a list entry and a small string for every
 * character when it was built from slices, over a gigabyte, and thirty bytes a character when
 * it was built a character at a time.
 */
export function quote(s: string): string {
  let first = -1
  for (let i = 0; i < s.length && first < 0; i++) if (escapes(s, i)) first = i
  if (first < 0) return "'" + s + "'"
  const parts: string[] = ["'"]
  // One buffer for every call (a call runs no code but its own, so two are never in it at once):
  // a new one for each string made a million short strings several times slower than before.
  const buffer = (scratch ??= (counted.buffers++, new Uint16Array(CHUNK)))
  let used = 0
  const flush = () => {
    if (used) parts.push(String.fromCharCode.apply(null, buffer.subarray(0, used) as unknown as number[]))
    used = 0
  }
  const put = (unit: number) => {
    if (used === CHUNK) flush()
    buffer[used++] = unit
  }
  /** The ordinary characters from `from` up to `to`. */
  const plain = (from: number, to: number) => {
    if (to - from >= LONG_RUN) {
      flush()
      parts.push(s.slice(from, to))
    } else for (let k = from; k < to; k++) put(s.charCodeAt(k))
  }
  let from = 0
  for (let i = first; i < s.length; i++) {
    if (!escapes(s, i)) continue // (neither half of a whole pair is escaped)
    const c = s.charCodeAt(i)
    plain(from, i)
    from = i + 1
    put(0x5c)
    if (c === 0x27 || c === 0x5c) put(c)
    else if (c === 0x0a) put(0x6e)
    else if (c === 0x0d) put(0x72)
    else if (c === 0x09) put(0x74)
    else {
      put(0x75)
      for (let shift = 12; shift >= 0; shift -= 4) put(HEX.charCodeAt((c >> shift) & 15))
    }
  }
  plain(from, s.length)
  flush()
  parts.push("'")
  return parts.join('')
}
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff
/**
 * Whether the code unit at `i` has to be escaped: a quote, a backslash, a control character, a
 * line or paragraph separator, or HALF of a surrogate pair on its own (the first half of a
 * whole pair does not; `quote` steps over the second).
 */
function escapes(s: string, i: number): boolean {
  const c = s.charCodeAt(i)
  if (c === 0x27 || c === 0x5c || c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029) return true
  if (c < 0xd800 || c > 0xdfff) return false
  if (c <= 0xdbff) return !isLow(s.charCodeAt(i + 1))
  const before = i > 0 ? s.charCodeAt(i - 1) : 0
  return !(before >= 0xd800 && before <= 0xdbff)
}

/** The author's own range string, when the label kept it (`one of a-f0-9`), else one built from the ranges. */
function specOf(n: Extract<Node, { kind: 'chars' }>): string {
  const prefix = n.negated ? 'anything but ' : 'one of '
  // The label is anyone's text, up to the text limit: only one short enough to be a range
  // string is read as one.
  if (n.label && n.label.length - prefix.length <= MAX_RANGE_STRING && n.label.startsWith(prefix)) {
    const own = n.label.slice(prefix.length)
    if (own && sameRanges(parseRangeString(own), n.ranges)) return own
  }
  return spec(n.ranges)
}

/** A range string that reads back to exactly these ranges: `-` and `\` escaped, `x-y` for runs. */
function spec(ranges: Ranges): string {
  const one = (cp: number) => (cp === 0x2d || cp === 0x5c ? '\\' : '') + String.fromCodePoint(cp)
  // A lone dash goes LAST, where it is itself without an escape: `0-9a-z-`, as people write it.
  const dash = ranges.some(([a, b]) => a === 0x2d && b === 0x2d)
  const body = ranges
    .filter(([a, b]) => !(dash && a === 0x2d && b === 0x2d))
    .map(([a, b]) => (a === b ? one(a) : b === a + 1 ? one(a) + one(b) : `${one(a)}-${one(b)}`))
    .join('')
  return dash ? body + '-' : body
}
