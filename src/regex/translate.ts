/**
 * `fromRegex()`: a regex in, an EQUIVALENT pattern out, or a refusal that says why.
 *
 * A regex backtracks; a pattern does not. The two agree exactly when backtracking could never
 * change the outcome, and the translator PROVES that, site by site, before it translates:
 *
 *   - A repetition is possessive here. That agrees with a greedy regex when what can follow the
 *     repetition never starts with a character the repeated item could start with: then giving
 *     an item back could never let the rest match. (`\d+-` agrees; `\d+5` does not.)
 *   - `oneOf` takes the first option that matches. That agrees with `|` when no two options can
 *     start with the same character (and an option that can match nothing comes last).
 *   - Either check passes trivially when NOTHING that follows can fail: a search (`find`) ends
 *     as soon as the regex does, so at the end of the regex the first success is the final one.
 *   - A lazy `C*?` followed by the rest R becomes `until(oneOf(R, not C))` then R: the first
 *     place R matches, as the regex finds it by trying the shortest first.
 *
 * What fails a check is refused with a `RegexRefusal`: its `code` (counted by the report), where
 * in the source, and what to write instead. A silent wrong answer is the worst outcome here, so
 * the translator says no rather than guess; the differential tests are the evidence it is right.
 *
 * The result has the regex's SEARCH semantics: use it with `find`, `findAll`, `replaceAll`,
 * `split`, `occursIn` (a `^…$` regex also works with `matches`). Unnamed groups capture as
 * `$1`, `$2`, …; named groups by their name. Pattern reads code points: a regex without the `u`
 * flag reads UTF-16 units, so the two can differ on characters beyond the BMP (emoji), and
 * nowhere else.
 */
import type { Node, Ranges } from '../nodes'
import { complement as complementOf, meet, normalize, sameRanges, rangeString } from '../chars'
import { NOUNS, WORD_BOUNDARY, Pattern, PatternBudgetError, clashingName } from '../pattern'
import { isIdentifier } from '../chars'
import { capturing, counted, fixedWidth, heightOf, LIMITS, metaOf, sizeOf, textOf } from '../nodes'
import { parseRegex, RegexRefusal, spend, type RNode } from './parse'

export { RegexRefusal, type RefusalCode } from './parse'

/** A regex value or its source; `flags` applies to a source string. */
export function fromRegex(regex: { source: string; flags: string } | string, flags = ''): Pattern {
  const source = typeof regex === 'string' ? regex : regex.source
  const flagString = typeof regex === 'string' ? flags : regex.flags
  const { ast } = parseRegex(source, flagString)
  const node = new Translator(source).translate(ast, ACCEPT, false)
  // One regex group can become several levels of pattern, so the depth of what was made is
  // checked here: the translator's refusals are coded, never a plain error from further in.
  const depth = heightOf(node) - 1
  if (depth > LIMITS.depth)
    throw new RegexRefusal('too-large', 0, `this regex becomes a pattern nested ${depth} deep, and a pattern nests at most ${LIMITS.depth}`, 'Flatten it, or write the pattern directly')
  // A lazy quantifier writes what follows it twice (once as where its run stops), so a row of
  // them doubles the pattern each time: eighteen in 55 characters are over the size limit.
  if (sizeOf(node) > LIMITS.size)
    throw new RegexRefusal('too-large', 0, `this regex becomes a pattern of more than ${LIMITS.size} nodes written out (each lazy quantifier writes what follows it twice)`, 'Use fewer lazy quantifiers in a row, or write the pattern directly: .until(x)')
  if (textOf(node) > LIMITS.text)
    throw new RegexRefusal('too-large', 0, `this regex becomes a pattern holding more than ${LIMITS.text} characters of text written out (a \\b is nearly 400, and a lazy quantifier writes what follows it twice)`, 'Shorten it, or write the pattern directly')
  const made = new Pattern(node)
  // The checks a pattern gets when it is first used, made now: a regex is refused here, by the
  // translator and with a code, or the pattern it becomes can be used. (Any other plain error
  // from this line is a mistake in the translator, not a refusal.)
  try {
    made.occursIn('', { maxSteps: 1 })
  } catch (e) {
    // Two groups that can both match, kept under one name: `(?<n>a)(?<n>b)`. (The same name in
    // two options of a | is fine: only one can match. A group named like an unnamed group's
    // number, `(a)(?<$1>b)`, is refused by the parser.)
    const clash = clashingName(e)
    if (clash !== undefined)
      throw new RegexRefusal('capture-name', lastGroupNamed(ast, clash), `two groups that can both match would be kept under the one name ${JSON.stringify(clash)}`, 'Give one of them another name')
    if (!(e instanceof PatternBudgetError)) throw e
  }
  return made
}

/**
 * What can come next: the characters the rest of the match can start with, and whether it
 * ALWAYS succeeds (nothing left that can fail). Sets may be too big (that only refuses more),
 * never too small.
 */
interface Next {
  chars: Ranges
  always: boolean
  /**
   * The rest begins with `\b` (or `\B`): which characters may follow depends on the one BEFORE,
   * which only the item ahead of it knows (see `afterItem`). `word` is the set \b looks at, `k`
   * what follows the boundary.
   */
  boundary?: { word: Ranges; negated: boolean; k: Next }
}

// Set operations, each counted by the ranges it handles: a regex that makes the translator do
// too much of this is refused (`spend`). What is counted: these, each `first`, each part
// translated or stripped of its captures, each item a sequence is rebuilt from, the rest handed
// on by a lazy quantifier, and the sweep over an alternation's options. A regex cannot take
// long by any of those; work that is not on this list is not bounded by the count.
/**
 * `made`, unless it is the same set as one it was made from: then that one. What may come next
 * is kept for every position of a sequence, and is often the same set as at the position after
 * (a lookahead, a boundary, an optional item that adds nothing new): 1,900 lookaheads before a
 * class of 2,000 characters held 1,900 copies of the class, 300 MB, where one will do.
 */
export const kept = (made: Ranges, a: Ranges, b: Ranges): Ranges => (sameRanges(made, a) ? a : sameRanges(made, b) ? b : made)
/**
 * The union of two NORMALIZED sets (sorted, apart), reusing their [from, to] pairs wherever a
 * range comes through unchanged. `union` in chars.ts copies every pair, which is right for a
 * set someone may go on to change; nothing here changes a set once it is made, and a run of
 * optional items keeps a set for each position, each one range longer than the last. Copied,
 * 2,000 such items held 160 MB; shared, each set costs a list of references.
 */
export function unite(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = []
  let i = 0
  let j = 0
  let last: [number, number] | undefined
  let ours = false // whether `last` is a pair made here, which may be written to
  while (i < a.length || j < b.length) {
    const r = j >= b.length || (i < a.length && a[i]![0] <= b[j]![0]) ? a[i++]! : b[j++]!
    if (last && r[0] <= last[1] + 1) {
      if (r[1] > last[1]) {
        if (!ours) {
          last = [last[0], last[1]]
          out[out.length - 1] = last
          ours = true
        }
        last[1] = r[1]
      }
    } else {
      last = r
      ours = false
      out.push(r)
    }
  }
  return out
}
/** The intersection of two NORMALIZED sets, reusing a pair wherever a range comes through whole: as `unite`, and for the same reason. */
export function cross(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const x = a[i]!
    const y = b[j]!
    const from = Math.max(x[0], y[0])
    const to = Math.min(x[1], y[1])
    if (from <= to) out.push(from === x[0] && to === x[1] ? x : from === y[0] && to === y[1] ? y : [from, to])
    if (x[1] < y[1]) i++
    else j++
  }
  return out
}
const union = (a: Ranges, b: Ranges): Ranges => (spend(a.length + b.length), kept(unite(a, b), a, b))
const intersect = (a: Ranges, b: Ranges): Ranges => (spend(a.length + b.length), kept(cross(a, b), a, b))
const complement = (a: Ranges): Ranges => (spend(a.length), complementOf(a))
/** `intersect` when one side may be far larger than the other (every set here is normalized). */
const overlap = (a: Ranges, b: Ranges): Ranges => (spend(Math.min(a.length, b.length) * 8), meet(a, b))

const ALL: Ranges = [[0, 0x10ffff]]
/** The end of the regex, in a search: anything may follow, and the match is already made. */
const ACCEPT: Next = { chars: ALL, always: true }
/** Nothing: used to ask what an item starts with when it consumes a character. */
const NOTHING: Next = { chars: [], always: false }

/** Matches the empty string: `(?:)`, `x{0}`. Pattern has no empty sequence, so: none of anything. */
const EMPTY: Node = { kind: 'repeat', item: { kind: 'anyChar' }, min: 0, max: 0 }
/**
 * Matches nothing, anywhere: `[]`. A class "not any character", which is what `[^\s\S]` becomes,
 * so it is one character wide as a class is: a lookbehind of `[]x|ax` is two characters either
 * way. (0.1.0 made a class with NO ranges, which no pattern may hold: its JSON could not be read
 * back and its `toCode()` did not run.)
 */
const NEVER: Node = { kind: 'describedAs', label: 'a character from an empty set', item: { kind: 'chars', ranges: ALL, negated: true } }
const isEmpty = (n: Node) => n.kind === 'repeat' && n.max === 0

const NAMED: [Ranges, Node][] = (['digit', 'hexDigit', 'letter', 'lowercaseLetter', 'uppercaseLetter', 'wordChar', 'whitespace'] as const).map(
  (k) => [(NOUNS[k] as { ranges: Ranges }).ranges, NOUNS[k]]
)

/** Can the node match without consuming a character (in some situation)? */
function nullable(n: RNode): boolean {
  switch (n.t) {
    case 'set':
      return false
    case 'seq':
      return n.items.every(nullable)
    case 'alt':
      return n.options.some(nullable)
    case 'repeat':
      return n.min === 0 || nullable(n.item)
    case 'capture':
      return nullable(n.item)
    default:
      return true // empty, assertions, lookahead
  }
}

/** What `n` followed by `k` can start with. */
function first(n: RNode, k: Next): Next {
  spend(1)
  switch (n.t) {
    case 'empty':
      return k
    case 'set':
      return { chars: n.ranges, always: false }
    case 'seq': {
      let next = k
      for (let i = n.items.length - 1; i >= 0; i--) next = first(n.items[i]!, next)
      return next
    }
    case 'alt': {
      // One union of all the options' sets: joining them one at a time sorted the growing set
      // again for each option (20,000 options that do not merge: 8 s).
      const each = n.options.map((o) => first(o, k))
      let ranges = 0
      for (const f of each) ranges += f.chars.length
      spend(ranges)
      return { chars: normalize(each.flatMap((f) => f.chars)), always: each.some((f) => f.always) }
    }
    case 'repeat': {
      if (n.max === 0) return k
      const f = first(n.item, k)
      return n.min === 0 ? join(f, k) : f
    }
    case 'capture':
      return first(n.item, k)
    case 'boundary':
      return { chars: k.chars, always: false, boundary: { word: (n.item as { ranges: Ranges }).ranges, negated: n.negated, k } }
    case 'look': {
      // A lookbehind constrains what came BEFORE, so it says nothing about what follows.
      if (n.behind) return { chars: k.chars, always: false }
      // The rest must match here too, so it starts with no more than k does; a positive
      // lookahead also requires the next character to start its own item.
      if (n.negative) return { chars: k.chars, always: false }
      const f = first(n.item, ACCEPT)
      return { chars: intersect(k.chars, f.chars), always: false }
    }
    case 'start':
      return { chars: k.chars, always: false }
    case 'end':
      return { chars: [], always: false }
  }
}

/**
 * What may follow a repeated one-character `item` when the rest begins with a word boundary:
 * the character before the boundary is then one of the item's, so for `\w+\b` only a non-word
 * character (or the end) can follow, and giving a character back could never help. Otherwise k.
 */
function afterItem(rep: Extract<RNode, { t: 'repeat' }>, k: Next): Next {
  const b = k.boundary
  const item = rep.item
  // At least one: with none, the character before is not the item's (`\w*\b(?=\w)` can match empty).
  if (!b || item.t !== 'set' || rep.min < 1) return k
  const inside = sameRanges(intersect(item.ranges, b.word), item.ranges)
  const outside = !intersect(item.ranges, b.word).length
  if (!inside && !outside) return k
  // After a word character, \b needs a non-word one next (\B a word one); after a non-word, the reverse.
  const wantWord = inside === b.negated
  const chars = wantWord ? intersect(b.k.chars, b.word) : intersect(b.k.chars, complement(b.word))
  return { chars, always: false }
}

const join = (a: Next, b: Next): Next => ({
  chars: union(a.chars, b.chars),
  always: a.always || b.always,
})

/** What the node starts with when it consumes a character. */
const consumes = (n: RNode): Ranges => first(n, NOTHING).chars

const quote = (cps: Ranges) => {
  const s = rangeString(cps)
  return s.length > 24 ? s.slice(0, 24) + '…' : s
}

class Translator {
  constructor(readonly source: string) {}
  /** Lazy quantifiers being translated, one inside the next. */
  #lazies = 0

  /** `n`, then something that can start as `k` says. `inList`: inside a repetition. */
  /**
   * Translations with nothing after them (a lookaround's body and its options), by regex node.
   * A lookbehind of several options translates the whole, then each option: without this each
   * level of nesting translated its inside twice, and a regex of 150 characters took seconds.
   */
  readonly #translated = new Map<RNode, Map<number, Node>>()

  translate(n: RNode, k: Next, inList: boolean, inLook = false): Node {
    if (k !== ACCEPT) return this.translateNode(n, k, inList, inLook)
    const key = (inList ? 1 : 0) + (inLook ? 2 : 0)
    let known = this.#translated.get(n)
    const before = known?.get(key)
    if (before) return before
    const node = this.translateNode(n, k, inList, inLook)
    if (!known) this.#translated.set(n, (known = new Map()))
    known.set(key, node)
    return node
  }

  translateNode(n: RNode, k: Next, inList: boolean, inLook = false): Node {
    counted.translated++
    spend(1, n.at)
    switch (n.t) {
      case 'empty':
        return EMPTY
      case 'set':
        return this.set(n)
      case 'start':
        return { kind: 'start' }
      case 'end':
        return { kind: 'end' }
      case 'look': {
        // A JavaScript lookahead is atomic: its first success is final, as in Pattern.
        // A lookbehind must END where it stands, so "as few as possible" is not "the minimum"
        // there, and lazy or greedy accept the same text: it is read as greedy, and then one of
        // varying width is refused below. (`(?<=abc*?)` was read as `(?<=ab)`: a wrong answer.)
        const body = n.behind ? unlazy(n.item) : n.item
        const item = this.translate(body, ACCEPT, inList, true)
        if (!n.behind)
          return n.negative ? { kind: 'notFollowedBy', item: stripCaptures(item) } : { kind: 'followedBy', item }
        // A lookbehind of ONE fixed width is exact: every way it could match starts that far back,
        // and since every choice inside has the same width, the first success is as good as any.
        // One of varying width would need a scan back, which Pattern does not do (it is the
        // ReDoS surface this library exists to avoid).
        // `(?<=^|,)`: each option its own fixed-width check (preceded by one of them, or by none).
        if (fixedWidth(item) === null && body.t === 'alt') {
          const each = body.options.map((o) => {
            const it = stripCaptures(this.translate(o, ACCEPT, inList, true))
            if (fixedWidth(it) === null)
              throw new RegexRefusal('lookbehind', o.at, 'this lookbehind option can match text of different lengths, and Pattern looks back only a set distance', 'Make it one length (\\d{3}, not \\d+)')
            return { kind: n.negative ? 'notPrecededBy' : 'precededBy', item: it } as Node
          })
          return n.negative ? { kind: 'sequence', items: each } : { kind: 'oneOf', options: each }
        }
        if (fixedWidth(item) === null)
          throw new RegexRefusal('lookbehind', n.at, 'this lookbehind can match text of different lengths, and Pattern looks back only a set distance', 'Make it one length (\\d{3}, not \\d+), or, for a search, begin with pattern.startAfter(x)')
        return { kind: n.negative ? 'notPrecededBy' : 'precededBy', item: stripCaptures(item) }
      }
      case 'boundary': {
        const w = this.set(n.item as Extract<RNode, { t: 'set' }>)
        if (!n.negated && w === NOUNS.wordChar) return WORD_BOUNDARY
        const side = (before: boolean, after: boolean): Node => ({
          kind: 'sequence',
          items: [{ kind: before ? 'precededBy' : 'notPrecededBy', item: w }, { kind: after ? 'followedBy' : 'notFollowedBy', item: w }],
        })
        return { kind: 'oneOf', options: n.negated ? [side(true, true), side(false, false)] : [side(true, false), side(false, true)] }
      }
      case 'capture': {
        refuseCapture(n, inList, inLook) // before its content is translated, so this is the reason given
        return capture(n, this.translate(n.item, k, inList, inLook), inList, inLook)
      }
      case 'alt':
        return this.alternation(n, k, inList, inLook)
      case 'repeat':
        return this.repetition(n, k, inList, inLook)
      case 'seq':
        return this.sequence(n.items, k, inList, inLook)
    }
  }

  set(n: Extract<RNode, { t: 'set' }>): Node {
    const { ranges, negated } = n
    if (ranges.length === 0 && !negated) return NEVER // `[^\w\W]` stays a class: "not any character"
    if (ranges.length === 1 && ranges[0]![0] === ranges[0]![1])
      return { kind: 'literal', text: String.fromCodePoint(ranges[0]![0]) }
    // An ASCII letter in either case (the i flag): a caseless literal, which reads as text. Not
    // k: \u212a (the Kelvin sign) lowercases to k, and only `iu` regexes match it.
    if (ranges.length === 2 && ranges[0]![0] === ranges[0]![1] && ranges[1]![0] === ranges[1]![1]) {
      const [a, b] = [ranges[0]![0], ranges[1]![0]]
      if (a >= 65 && a <= 90 && b === a + 32 && a !== 75)
        return { kind: 'literal', text: String.fromCharCode(b), caseless: true }
    }
    if (sameRanges(ranges, ALL)) return { kind: 'anyChar' }
    for (const [r, noun] of NAMED) if (sameRanges(r, ranges)) return noun
    if (negated) return { kind: 'chars', ranges: complement(ranges), negated: true }
    return { kind: 'chars', ranges }
  }

  sequence(items: RNode[], k: Next, inList: boolean, inLook: boolean): Node {
    // What follows each item: the items after it, then k.
    const follows: Next[] = new Array(items.length)
    let next = k
    for (let i = items.length - 1; i >= 0; i--) {
      follows[i] = next
      next = first(items[i]!, next)
    }
    const out: Node[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const lazy = lazyAt(item)
      if (lazy) {
        out.push(this.lazy(item, lazy, items.slice(i + 1), k, inList, inLook))
        break
      }
      out.push(this.translate(item, follows[i]!, inList, inLook))
    }
    return flatten(out)
  }

  /**
   * `C*? R` (or `C+? R`, or either inside a capture): the shortest run of C after which the rest
   * R matches. That is `until(oneOf(R, not C))`, then R. Exact when R is everything left of the
   * regex (nothing after R can fail and send the regex back for a longer run).
   */
  lazy(item: RNode, rep: Extract<RNode, { t: 'repeat' }>, rest: RNode[], k: Next, inList: boolean, inLook: boolean): Node {
    if (!k.always)
      throw new RegexRefusal('lazy', rep.at, 'this lazy quantifier is followed by more than the end of the regex, so its stopping point can depend on a later retry', 'Say where it stops: .until(x) then x, at the end')
    if (rep.item.t !== 'set' || (rep.max !== null) || rep.min > 1)
      throw new RegexRefusal('lazy', rep.at, 'a lazy quantifier is read only on one character class (x*? or x+?)', 'Say where it stops: .until(x)')
    // Each lazy quantifier puts what follows it a level deeper (inside its `until`), and what
    // follows is translated first. So a row of them is refused on the way DOWN, at the depth no
    // pattern may have, before anything is built: 1,250 in a row took 25 s and 3 GB to refuse.
    if (rest.length && this.#lazies >= LIMITS.depth)
      throw new RegexRefusal('too-large', rep.at, `more than ${LIMITS.depth} lazy quantifiers follow one another, and each puts the rest of the pattern a level deeper`, 'Use fewer lazy quantifiers in a row, or write the pattern directly: .until(x)')
    spend(rest.length, rep.at) // the rest is handed on as a list of its own
    this.#lazies++
    try {
      return this.lazyRun(item, rep, rep.item, rest, k, inList, inLook)
    } finally {
      this.#lazies--
    }
  }

  lazyRun(item: RNode, rep: Extract<RNode, { t: 'repeat' }>, set: Extract<RNode, { t: 'set' }>, rest: RNode[], k: Next, inList: boolean, inLook: boolean): Node {
    // The refusals a capture gets anywhere else. This path makes its capture itself, and two of
    // its three ways out used to skip them: the pattern was returned, and failed when first used.
    if (item.t === 'capture') refuseCapture(item, inList, inLook)
    const r = this.sequence(rest, k, inList, inLook)
    const c = this.set(set)
    // The run also stops at a character that is not C, unless C is every character (`[^]`, or
    // `.` with the s flag): then there is no such character, and no set to make of none.
    const notC = complement(set.ranges)
    const stop = notC.length
      ? { kind: 'oneOf', options: [stripCaptures(r), this.set({ ...set, ranges: notC, negated: !set.negated })] } as Node
      : stripCaptures(r)
    const run: Node = rep.min === 1
      ? { kind: 'sequence', items: [c, { kind: 'until', item: stop }] }
      : { kind: 'until', item: stop }
    const lazyPart = item.t === 'capture' ? capture(item, run, inList, inLook) : run
    if (rest.length === 0) {
      // Nothing after: the shortest run is the minimum.
      const min: Node = rep.min === 1 ? c : EMPTY
      return item.t === 'capture' ? capture(item, min, inList, inLook) : min
    }
    return flatten([lazyPart, r])
  }

  alternation(n: Extract<RNode, { t: 'alt' }>, k: Next, inList: boolean, inLook: boolean): Node {
    const options = n.options.map((o) => this.translate(o, k, inList, inLook))
    if (!k.always) {
      const starts = n.options.map(consumes)
      // For each option, the first later one it shares a starting character with: found in one
      // sweep (comparing every pair was quadratic: 5,000 options took a second).
      const later = firstOverlaps(starts)
      const lastIsNullable = nullable(n.options[n.options.length - 1]!)
      for (let i = 0; i < n.options.length; i++) {
        const oi = n.options[i]!
        if (nullable(oi) && i < n.options.length - 1)
          throw new RegexRefusal('alternation-backtracks', oi.at, `option ${i + 1} of this | can match nothing, so a regex tries the later options when the rest fails`, 'Put the option that can match nothing last')
        const j = later[i]
        if (j !== undefined) {
          const both = intersect(starts[i]!, starts[j]!)
          throw new RegexRefusal('alternation-backtracks', n.options[j]!.at, `options ${i + 1} and ${j + 1} of this | can both start with ${quote(both)}, so the regex retries the later one when the rest fails`, 'Make the options start differently, or put the longer one first and say where it ends')
        }
        const last = n.options[n.options.length - 1]!
        if (i < n.options.length - 1 && lastIsNullable) {
          const both = overlap(starts[i]!, k.chars)
          if (both.length)
            throw new RegexRefusal('alternation-backtracks', last.at, `the last option of this | can match nothing, and what follows can start with ${quote(both)}, as option ${i + 1} can`)
        }
      }
    }
    // An option that can never match (`[]`) is no option: leaving it out changes nothing but the
    // pattern's shape, and keeps a lookbehind of `(?:a|[])` one character wide.
    const live = options.filter((o) => o !== NEVER)
    return live.length === 0 ? NEVER : live.length === 1 ? live[0]! : { kind: 'oneOf', options: live }
  }

  repetition(n: Extract<RNode, { t: 'repeat' }>, after: Next, inList: boolean, inLook: boolean): Node {
    const { min, max } = n
    const k = afterItem(n, after)
    if (max === 0) return EMPTY
    if (n.lazy) {
      if (k.always) {
        // At the end of the regex, the shortest is the minimum.
        if (min === 0) return EMPTY
        return this.repetition({ ...n, lazy: false, max: min }, k, inList, inLook)
      }
      throw new RegexRefusal('lazy', n.at, 'this lazy quantifier is followed by more than the end of the regex, so its stopping point can depend on a later retry', 'Say where it stops: .until(x) then x')
    }
    if (nullable(n.item))
      throw new RegexRefusal('empty-repetition', n.at, 'the repeated item can match nothing, so how often it repeats is not determined', 'Repeat something that always consumes a character')
    const starts = consumes(n.item)
    if (!k.always && min !== max) {
      const both = overlap(starts, k.chars)
      if (both.length)
        throw new RegexRefusal('repetition-backtracks', n.at, `this repetition can consume ${quote(both)}, which what follows it can also start with, so the regex only matches by giving some back`, 'Say where the repetition stops: repeat only what cannot start what follows, or use .until(…)')
    }
    // Inside the item, what follows is another item or k; the rest always succeeds only once the
    // minimum is met.
    const inner: Next = {
      chars: union(starts, k.chars),
      always: k.always && min <= 1,
    }
    const list = max !== 1
    const item = this.translate(n.item, inner, inList || list, inLook)
    return { kind: 'repeat', item, min, max }
  }
}

/** Where the last group of this name starts: the one that would overwrite the others. */
function lastGroupNamed(n: RNode, name: string): number {
  let at = 0
  const visit = (x: RNode): void => {
    if (x.t === 'capture' && x.name === name) at = x.at
    if (x.t === 'seq') x.items.forEach(visit)
    else if (x.t === 'alt') x.options.forEach(visit)
    else if (x.t === 'repeat' || x.t === 'capture' || x.t === 'look') visit(x.item)
  }
  visit(n)
  return at
}

/** The same regex with no quantifier lazy: for a lookbehind, where lazy and greedy accept the same text. */
function unlazy(n: RNode): RNode {
  switch (n.t) {
    case 'repeat': {
      const item = unlazy(n.item)
      return n.lazy || item !== n.item ? { ...n, item, lazy: false } : n
    }
    case 'seq': {
      const items = n.items.map(unlazy)
      return items.some((x, i) => x !== n.items[i]) ? { ...n, items } : n
    }
    case 'alt': {
      const options = n.options.map(unlazy)
      return options.some((x, i) => x !== n.options[i]) ? { ...n, options } : n
    }
    case 'capture': {
      const item = unlazy(n.item)
      return item !== n.item ? { ...n, item } : n
    }
    default:
      return n // a lookahead or lookbehind inside is read on its own terms, when it is reached
  }
}

/** The lazy repetition at this sequence item (directly, or as a capture's whole content). */
function lazyAt(n: RNode): Extract<RNode, { t: 'repeat' }> | null {
  if (n.t === 'repeat' && n.lazy) return n
  if (n.t === 'capture' && n.item.t === 'repeat' && n.item.lazy) return n.item
  return null
}

/** Merge adjacent one-character literals into one; drop empty sequences. */
function flatten(items: Node[]): Node {
  const out: Node[] = []
  for (const it of items) {
    const parts = it.kind === 'sequence' ? it.items : [it]
    spend(parts.length)
    for (const p of parts) {
      if (isEmpty(p)) continue
      const last = out[out.length - 1]
      if (p.kind === 'literal' && last?.kind === 'literal' && canJoin(last, p))
        out[out.length - 1] = {
          kind: 'literal',
          text: last.text + p.text,
          ...(last.caseless || p.caseless ? { caseless: true } : {}),
        }
      else out.push(p)
    }
  }
  return out.length === 0 ? EMPTY : out.length === 1 ? out[0]! : { kind: 'sequence', items: out }
}

type Literal = Extract<Node, { kind: 'literal' }>
const uncased = (text: string) => text.toLowerCase() === text && text.toUpperCase() === text
/** Two literals read as one when both are case-sensitive, or the case-sensitive one has no letters. */
const canJoin = (a: Literal, b: Literal) =>
  !!a.caseless === !!b.caseless || (a.caseless ? uncased(b.text) : uncased(a.text))

/** The same node without captures: for zero-width checks, which record nothing. */
/**
 * For each set of characters, the index of the first LATER set that shares a character with it,
 * if any. One sweep from the last set to the first, keeping which set owns each range so far
 * (the earliest of those seen, since each new one takes over what it covers).
 */
export function firstOverlaps(sets: Ranges[]): Array<number | undefined> {
  let ranges = 0
  for (const set of sets) ranges += set.length
  spend(sets.length + ranges)
  const out = new Array<number | undefined>(sets.length)
  if (ranges === 0) return out
  // Every point where a range starts or stops, in order: between two neighbours, each set is
  // wholly in or wholly out. A range is then a run of those gaps.
  const cuts = new Uint32Array(ranges * 2)
  let n = 0
  for (const set of sets)
    for (const [a, b] of set) {
      cuts[n++] = a
      cuts[n++] = b + 1
    }
  cuts.sort()
  let distinct = 1
  for (let k = 1; k < n; k++) if (cuts[k] !== cuts[k - 1]) cuts[distinct++] = cuts[k]!
  const gapAt = (point: number): number => {
    let lo = 0
    let hi = distinct - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cuts[mid]! < point) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  // A tree over the gaps. `took[x]` is the earliest set (lowest number) that covers the whole
  // of x's span; `below[x]` is the earliest set with a range that STARTS under x. Sets are
  // entered last to first, so each one entered is earlier than all those in the tree. (A sorted
  // list of who owns what did this before, and inserting into the middle of it was quadratic:
  // 49,990 options in order took a second.)
  //
  // Why one side of each is enough. A range E that was entered and a range Q that is asked
  // about share a gap. Either E starts inside Q, and then the piece of Q that holds E's first
  // gap is above that gap, where `enter` wrote `below`; or E starts before Q, and then Q's first
  // gap is inside E, so one of the pieces E took is above it, where `earliest` reads `took`.
  let leaves = 1
  while (leaves < distinct) leaves <<= 1
  const NONE = sets.length
  const took = new Int32Array(leaves * 2).fill(NONE)
  const below = new Int32Array(leaves * 2).fill(NONE)
  /** The earliest set already entered that covers any of the gaps from `l` up to `r`. */
  const earliest = (l: number, r: number): number => {
    let found = NONE
    for (let x = l + leaves; x >= 1; x >>= 1) found = Math.min(found, took[x]!)
    for (let x = l + leaves, y = r + leaves; x < y; x >>= 1, y >>= 1) {
      if (x & 1) found = Math.min(found, below[x++]!)
      if (y & 1) found = Math.min(found, below[--y]!)
    }
    return found
  }
  /** Set `i` covers the gaps from `l` up to `r`. */
  const enter = (l: number, r: number, i: number): void => {
    for (let x = l + leaves, y = r + leaves; x < y; x >>= 1, y >>= 1) {
      if (x & 1) took[x++] = i
      if (y & 1) took[--y] = i
    }
    for (let x = l + leaves; x >= 1; x >>= 1) below[x] = i
  }
  for (let i = sets.length - 1; i >= 0; i--) {
    let first = NONE
    for (const [a, b] of sets[i]!) first = Math.min(first, earliest(gapAt(a), gapAt(b + 1)))
    if (first < NONE) out[i] = first
    for (const [a, b] of sets[i]!) enter(gapAt(a), gapAt(b + 1), i)
  }
  return out
}

/** A group may not capture inside a lookaround (it consumes nothing) or a repetition (a regex keeps only the last). */
function refuseCapture(group: { name: string; at: number }, inList: boolean, inLook: boolean): void {
  if (inLook)
    throw new RegexRefusal('capture-in-lookahead', group.at, `group ${group.name} captures inside a lookahead or lookbehind, which consumes nothing`, 'Capture outside the lookahead: pattern.ifFollowedBy(x).group(x).as(name)')
  if (inList)
    throw new RegexRefusal('capture-in-repetition', group.at, `group ${group.name} is repeated, and a regex keeps only its LAST repetition`, `Capture the whole repetition, or each item: pattern.oneOrMore(pattern.….as('item')).as('items')`)
}

/**
 * A capture for a regex group: the one place the translator makes one, so a name a capture
 * cannot have is refused here, with a code, whichever way the group is translated.
 */
function capture(group: { name: string; at: number }, item: Node, inList: boolean, inLook: boolean): Node {
  refuseCapture(group, inList, inLook) // here too, so no way of making a capture can skip it
  if (group.name.length > LIMITS.name)
    throw new RegexRefusal('capture-name', group.at, `the group's name is ${group.name.length} characters, and a capture's name is at most ${LIMITS.name}`, 'Give the group a shorter name')
  if (!isIdentifier(group.name))
    throw new RegexRefusal('capture-name', group.at, `the group's name ${JSON.stringify(group.name)} is not one a capture can have (ASCII letters, digits, _ and $; never __proto__)`, 'Rename the group')
  return { kind: 'capture', name: group.name, item }
}

/**
 * `n` without its captures, for the place a lazy quantifier's run stops (what follows it, tried
 * there for a match and for nothing else). Remembered per node: each lazy quantifier before a
 * piece asks for it again.
 */
function stripCaptures(n: Node): Node {
  // Nothing to strip: the node itself, not a copy of it. A copy of what was already stripped,
  // made again by each lazy quantifier before it, was cubic in a row of them.
  if (!capturing(n)) return n
  const meta = metaOf(n)
  if (meta.stripped) return meta.stripped
  spend(1)
  return (meta.stripped = strip(n))
}
function strip(n: Node): Node {
  counted.stripped++
  switch (n.kind) {
    case 'capture':
      return stripCaptures(n.item)
    case 'sequence':
      return { ...n, items: n.items.map(stripCaptures) }
    case 'oneOf':
      return { ...n, options: n.options.map(stripCaptures) }
    case 'repeat':
    case 'followedBy':
    case 'notFollowedBy':
    case 'precededBy':
    case 'notPrecededBy':
    case 'until':
    case 'describedAs':
      return { ...n, item: stripCaptures(n.item) }
    case 'separatedBy':
      return { ...n, item: stripCaptures(n.item), separator: stripCaptures(n.separator) }
    default:
      return n
  }
}
