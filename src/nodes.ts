/**
 * A pattern is DATA: a tree of these nodes, plain JSON, built by the vocabulary in
 * `pattern.ts` and run by `engine.ts`. Being data is what makes a pattern serializable,
 * inspectable (`describe()`), and safe to accept from someone else (`fromJSON` validates it):
 * there is no code in it to run.
 *
 * The set is CLOSED. Adding a kind means adding it here, to the engine, to `describe`, to
 * `fromJSON`'s validator and to `toCode`; the "every node kind is handled" tests in `pattern.test.ts` fail if any misses one.
 */

/** Inclusive code-point ranges, sorted and merged: `[[48, 57]]` is `0-9`. */
export type Ranges = Array<[number, number]>

export type Node =
  /** The exact text. `caseless` compares letters without regard to case. */
  | { kind: 'literal'; text: string; caseless?: boolean }
  /** ONE character in (or, negated, not in) the ranges. `label`/`plural` name it for people. */
  | {
      kind: 'chars'
      ranges: Ranges
      negated?: boolean
      label?: string
      plural?: string
    }
  /** Any one character (a whole code point), newlines included. */
  | { kind: 'anyChar' }
  /** Each item in order. */
  | { kind: 'sequence'; items: Node[] }
  /** The FIRST option that matches (ordered choice). Later options are not tried after one succeeds. */
  | { kind: 'oneOf'; options: Node[] }
  /** `item` repeated, as many times as it matches, up to `max` (possessive: never gives back). */
  | { kind: 'repeat'; item: Node; min: number; max: number | null }
  /** Succeeds, consuming nothing, if `item` matches here. */
  | { kind: 'followedBy'; item: Node }
  /** Succeeds, consuming nothing, if `item` does NOT match here. */
  | { kind: 'notFollowedBy'; item: Node }
  /**
   * Succeeds, consuming nothing, if `item` matches the text just BEFORE here. `item` has one
   * fixed length (`fixedWidth`), so the check looks back a set distance: its work is bounded by
   * the pattern, never by the text (the builder and `fromJSON` refuse any other).
   */
  | { kind: 'precededBy'; item: Node }
  /** Succeeds, consuming nothing, if `item` does NOT match the text just before here. */
  | { kind: 'notPrecededBy'; item: Node }
  /** Matches `item` and records its value under `name`. */
  | { kind: 'capture'; name: string; item: Node }
  /** Matches `item`; `label` is what messages and descriptions call it. */
  | { kind: 'describedAs'; label: string; item: Node }
  | { kind: 'start' }
  | { kind: 'end' }
  | { kind: 'lineStart' }
  | { kind: 'lineEnd' }
  /**
   * Skips to the first place `item` matches (`after`: and past it). What is skipped is consumed
   * but is not part of the match: the match, its text and its value begin where this ends. Only
   * the FIRST step of a pattern.
   */
  | { kind: 'startAt'; item: Node; after?: boolean }
  /** Everything up to (not including) the first place `item` matches. Fails if it never does. */
  | { kind: 'until'; item: Node }
  /** A span opened and closed by `quote`. `escape`: a character, `'double'` (`""` inside `"…"`), or none. */
  | { kind: 'quoted'; quote: string; escape: string | 'double' | null }
  /** A NESTED span: `open … close`, closing at its own `close`; text inside `quotes` is skipped. */
  | {
      kind: 'balanced'
      open: string
      close: string
      quotes: string
      escape: string | null
    }
  /** Zero or more `item`s with `separator` between them (at least `min`). Its value is a list. */
  | { kind: 'separatedBy'; item: Node; separator: Node; min: number; trailing?: boolean }
  /**
   * One row of named columns, never crossing a line break. FIXED width (`widths`): each column
   * takes its width or what is left of the line, and its value is trimmed of padding. DELIMITED
   * (`separator`): each column is the text up to the separator or the line end, as written.
   * The value is a record, `{ name: value, … }`. An empty line is not a row.
   */
  | { kind: 'columns'; names: string[]; widths: number[] | null; separator: Node | null }
  /**
   * At the end of a line: the lines after it that are indented DEEPER than it (a Python body, a
   * Markdown list item's continuation), blank lines between them included. It stops before the
   * first non-blank line indented the same or less. Its value is the lines, dedented.
   */
  | { kind: 'indentedBlock' }
  /** JSON's number grammar; its value is a number. */
  | { kind: 'number' }
  /** An optional minus and digits, no leading zeros; its value is a number. */
  | { kind: 'integer' }

export type Kind = Node['kind']

/**
 * What a pattern may hold, so that ONE step is a bounded amount of work whatever the pattern.
 * The engine tests a delimiter at every position it scans, and looks each character up among
 * `balanced`'s quote characters: without these limits a pattern could make a single counted
 * step cost as much as it liked, and the step budget would bound nothing. Every pattern is made
 * through one validator (`admit.ts`), which refuses past them. Delimiters are counted
 * in UTF-16 code units, as `String.length` counts. Real ones are short (`"""`, `<!--`,
 * `<![CDATA[`, a PEM armour line of about 40); a longer marker is matched as text
 * (`pattern.text(open)…until(close)`), which is charged by its length. A label has no limit: it
 * is only ever shown, and what the engine shows is cut (see `said` in engine.ts). Every limit
 * here is one the builder enforces too, so what the builder makes always reads back.
 */
export const LIMITS = Object.freeze({
  /** A delimiter (a quote, an open, a close, an escape), in UTF-16 code units. */
  delimiter: 64,
  /** How many quote characters `balanced` may be told to skip over. */
  quotes: 8,
  /** A capture or column name, in UTF-16 code units. */
  name: 100,
  /** How deep a pattern may nest: the engine and every check recurse once a level. */
  depth: 200,
  /**
   * How many nodes a pattern is when written out as a tree, a piece used in two places counted
   * twice. `describe()`, `toCode()` and JSON all write it out, and any walk of a pattern that
   * does not remember what it has seen visits this many nodes at most.
   */
  size: 1_000_000,
  /**
   * How much TEXT a pattern holds when written out, in characters, counted the same way: its
   * literals, labels, names and delimiters, 16 for each range of a character class (about what
   * a range is in JSON) and 4 for each column width. Nodes alone do not bound what is written: a million-character
   * literal used in 400 options is 401 nodes and 400 million characters.
   */
  text: 16_000_000,
})
/** What one range of a character class counts as, in characters of text. */
export const RANGE_TEXT = 16

export const KINDS: readonly Kind[] = [
  'literal',
  'chars',
  'anyChar',
  'sequence',
  'oneOf',
  'repeat',
  'followedBy',
  'notFollowedBy',
  'precededBy',
  'notPrecededBy',
  'capture',
  'describedAs',
  'start',
  'end',
  'lineStart',
  'lineEnd',
  'until',
  'startAt',
  'quoted',
  'balanced',
  'separatedBy',
  'columns',
  'indentedBlock',
  'number',
  'integer',
]

/**
 * How many characters (code points) EVERY match of `node` is, or null when that varies. A
 * look-behind needs a fixed width: it then looks back exactly that far, once, so its cost is set
 * by the pattern alone. Zero-width checks count as 0, but only when their own pattern is fixed
 * too, so nothing inside a look-behind can scan the text without bound.
 */
/**
 * What the library has worked out about a node, kept ON the node in a PRIVATE FIELD.
 *
 * Nothing outside this module can see the field, read it, write it or copy it: it is not a
 * property (reflection does not list it, a proxy does not forward it, a prototype does not pass
 * it on), and only the class below can name it. Two earlier homes for this record were wrong:
 *
 * - Weak tables keyed by node. On V8 those slow sharply past a few million keys, and they were
 *   shared by every pattern in the process: a hundred large patterns made each later one slow.
 * - A property under a symbol. `Object.getOwnPropertySymbols` hands the symbol to anyone who
 *   holds a node, so a caller could mark an object of its own as already checked, or change
 *   what the library believed about a real node (its width, its size, its table).
 *
 * A field costs nothing to find and goes when the node goes.
 */
export interface Meta {
  /** Made or validated by this library, and frozen. */
  sealed?: true
  height?: number
  size?: number
  text?: number
  widthKnown?: true
  width?: number | null
  capturing?: boolean
  skipsFirst?: true
  skipsLater?: true
  messages?: Map<string | number, string>
  stripped?: Node
  /** A long character class as one flat table (see `rangeTable`). */
  table?: Uint32Array
}

/** A constructor that returns the object it is given, so a class extending it can put a field on that object. */
const Given = function (o: object) {
  return o
} as unknown as new (o: object) => object

/**
 * A private slot on objects: `put` a value on one, and only whoever holds what this returns can
 * `get` it back. Each call makes a slot of its own.
 */
export function slot<T>(): { put(o: object, value: T): void; has(o: object): boolean; get(o: object): T | undefined } {
  class Slot extends Given {
    #value!: T
    constructor(o: object, value: T) {
      super(o) // `this` is now `o`
      this.#value = value
    }
    static has(o: object): boolean {
      return #value in o
    }
    static get(o: object): T | undefined {
      return #value in o ? (o as Slot).#value : undefined
    }
  }
  return { put: (o, value) => void new Slot(o, value), has: Slot.has, get: Slot.get }
}
const record = slot<Meta>()

/**
 * The record for `node`, made on first asking. Only ever called on a node this library built
 * (the validator's, the translator's, a constant): a caller's object is never marked.
 */
export function metaOf(node: Node): Meta {
  let m = record.get(node)
  if (m === undefined) record.put(node, (m = {}))
  return m
}

/** The record of a node this library sealed, or undefined: asking does not make one. */
export function sealedMeta(x: unknown): Meta | undefined {
  if (typeof x !== 'object' || x === null) return undefined
  const m = record.get(x)
  return m?.sealed ? m : undefined
}

/**
 * Work done reading and checking patterns, COUNTED so tests can hold it linear (it is never
 * timed): widths, heights, sizes and texts worked out, nodes read by `admit`, nodes visited by the
 * first-use checks, names handled by the capture check, regex nodes translated, nodes rebuilt
 * without their captures, values compared by `toCode()` to recognise a named piece, buffers
 * made for quoting, characters of range strings read.
 */
export const counted = { widths: 0, heights: 0, sizes: 0, texts: 0, nodesRead: 0, checkVisits: 0, captureNames: 0, translated: 0, stripped: 0, compared: 0, buffers: 0, rangeStringsRead: 0 }

export function fixedWidth(node: Node): number | null {
  // Once per node: an option list asked its first option twice, so each level of nested choice
  // doubled the work, and a pattern a few kilobytes long took hours to read.
  const m = metaOf(node)
  if (m.widthKnown) return m.width as number | null
  const width = widthOf(node)
  m.width = width
  m.widthKnown = true
  return width
}

function widthOf(node: Node): number | null {
  counted.widths++
  switch (node.kind) {
    case 'literal': {
      let n = 0
      for (const _ of node.text) n++ // code points, not UTF-16 units
      return n
    }
    case 'chars':
    case 'anyChar':
      return 1
    case 'sequence': {
      let total = 0
      for (const item of node.items) {
        const w = fixedWidth(item)
        if (w === null) return null
        total += w
      }
      return total
    }
    case 'oneOf': {
      let width: number | null | undefined
      for (const option of node.options) {
        const w = fixedWidth(option)
        if (width === undefined) width = w
        else if (w !== width) return null
      }
      return width ?? null
    }
    case 'repeat': {
      if (node.max !== node.min) return null
      const w = fixedWidth(node.item)
      return w === null ? null : w * node.min
    }
    case 'followedBy':
    case 'notFollowedBy':
    case 'precededBy':
    case 'notPrecededBy':
      return fixedWidth(node.item) === null ? null : 0
    case 'capture':
    case 'describedAs':
      return fixedWidth(node.item)
    case 'start':
    case 'end':
    case 'lineStart':
    case 'lineEnd':
      return 0
    default:
      return null
  }
}

/** The nodes directly inside `node`, in order. */
export function children(node: Node): readonly Node[] {
  switch (node.kind) {
    case 'sequence':
      return node.items
    case 'oneOf':
      return node.options
    case 'repeat':
    case 'followedBy':
    case 'notFollowedBy':
    case 'precededBy':
    case 'notPrecededBy':
    case 'capture':
    case 'describedAs':
    case 'startAt':
    case 'until':
      return [node.item]
    case 'separatedBy':
      return [node.item, node.separator]
    case 'columns':
      return node.separator ? [node.separator] : NO_NODES
    default:
      return NO_NODES
  }
}
const NO_NODES: readonly Node[] = Object.freeze([])

/**
 * How many levels a node's tree has (a leaf is 1). Once per node, so a sub-pattern used in many
 * places is measured once. Patterns are made from the inside out, and each node is measured as
 * it is made, so this never recurses more than a level or two.
 */
export function heightOf(node: Node): number {
  const m = metaOf(node)
  if (m.height !== undefined) return m.height
  counted.heights++
  let h = 1
  for (const child of children(node)) h = Math.max(h, 1 + heightOf(child))
  m.height = h
  return h
}

/**
 * How many nodes a node's tree is when WRITTEN OUT: a piece used in two places counts twice.
 * `pattern.oneOf(p, p)` repeated doubles it each time, while the pattern itself grows by one
 * node, so this is what `describe()`, `toCode()` and JSON cost, and what `LIMITS.size` bounds.
 * Once per node; it stops counting past the largest exact integer.
 */
export function sizeOf(node: Node): number {
  const m = metaOf(node)
  if (m.size !== undefined) return m.size
  counted.sizes++
  let n = 1
  for (const child of children(node)) n = Math.min(n + sizeOf(child), Number.MAX_SAFE_INTEGER)
  m.size = n
  return n
}

/**
 * The pieces with `separator` between them, by concatenation. `join` copies every piece into a
 * new string, and `describe()` and `toCode()` build their answer a level at a time, so a long
 * piece was copied once for every level above it (depth times text: three seconds for the most
 * text a pattern may hold, 198 levels down). Concatenated, a piece is referred to until the
 * whole is used, and copied once.
 */
export function glue(pieces: readonly string[], separator: string): string {
  let out = ''
  for (let i = 0; i < pieces.length; i++) out += i ? separator + pieces[i]! : pieces[i]!
  return out
}

/**
 * The text a node holds itself (not its children's): every string in it, and `RANGE_TEXT` for
 * each range. Read from the node's own fields whatever its kind, so a kind added later is
 * counted without being listed here.
 */
export function ownText(node: Node): number {
  let n = 0
  for (const [key, value] of Object.entries(node)) {
    if (key === 'kind') continue
    if (typeof value === 'string') n += value.length
    else if (Array.isArray(value))
      for (const x of value) {
        if (typeof x === 'string') n += x.length
        else if (Array.isArray(x)) n += RANGE_TEXT
        else if (typeof x !== 'object') n += 4 // a number: a column's width
        else break // a list of nodes: they are counted as children
      }
  }
  return n
}

/**
 * How much text a node's tree is when WRITTEN OUT: as `sizeOf`, in characters. Once per node; it
 * stops counting past the largest exact integer.
 */
export function textOf(node: Node): number {
  const m = metaOf(node)
  if (m.text !== undefined) return m.text
  counted.texts++
  let n = ownText(node)
  for (const child of children(node)) n = Math.min(n + textOf(child), Number.MAX_SAFE_INTEGER)
  m.text = n
  return n
}

/**
 * Whether a match of `node` can carry captures: whether a `capture` is anywhere inside it.
 * A repetition keeps a list of its items' captures only when this is true; otherwise its value
 * is the text it matched and nothing is collected per item.
 */
export function capturing(node: Node): boolean {
  const m = metaOf(node)
  let known = m.capturing
  if (known !== undefined) return known
  switch (node.kind) {
    case 'capture':
      known = true
      break
    case 'sequence':
      known = node.items.some(capturing)
      break
    case 'oneOf':
      known = node.options.some(capturing)
      break
    case 'repeat':
    case 'followedBy':
    case 'notFollowedBy':
    case 'precededBy':
    case 'notPrecededBy':
    case 'describedAs':
    case 'startAt':
    case 'until':
      known = capturing(node.item)
      break
    case 'separatedBy':
      known = capturing(node.item) || capturing(node.separator)
      break
    case 'columns':
      known = node.separator !== null && capturing(node.separator)
      break
    default:
      known = false
  }
  m.capturing = known
  return known
}
