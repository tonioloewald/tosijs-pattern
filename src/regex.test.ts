import { describe as group, it, expect } from 'bun:test'
import { fromRegex, RegexRefusal, pattern, type RefusalCode } from './index'
import { differential, inputsFor } from '../scripts/regex-diff'

/**
 * Every row: a regex, and what its translation reads as. Each is also checked DIFFERENTIALLY
 * against the regex (the oracle) on generated inputs, below.
 */
const TRANSLATES: [RegExp, string][] = [
  [/^\d{3}-\d{4}$/, 'the start of the input, then exactly 3 digits, then "-", then exactly 4 digits, then the end of the input'],
  [/(\w+)@(\w+)\.com/, 'one or more word characters as $1, then "@", then one or more word characters as $2, then ".com"'],
  [/^v(?<major>\d+)\.(?<minor>\d+)$/, 'the start of the input, then "v", then one or more digits as major, then ".", then one or more digits as minor, then the end of the input'],
  [/yes|no/i, 'either "yes" in any case or "no" in any case'],
  [/\s*,\s*/, 'any number of whitespace, then ",", then any number of whitespace'],
  [/<b>(.*?)<\/b>/s, '"<b>", then everything up to "</b>" as $1, then "</b>"'],
  [/\d+(?:\.\d+)?/, 'one or more digits, then optionally (".", then one or more digits)'],
  // At the END of a regex nothing can fail afterwards, so even overlapping options agree.
  [/a|ab/, 'either "a" or "ab"'],
  [/\bcat\b/, 'a word boundary, then "cat", then a word boundary'],
  [/(?<=\$)\d+/, '(if preceded by "$"), then one or more digits'],
  [/(?<!\\)"/, '(if not preceded by "\\\\"), then "\\""'],
]

const MORE: RegExp[] = [
  /"(?:[^"\\]|\\.)*"/, /^\s+|\s+$/g, /[a-z_$][\w$]*/i, /^(.*?),(.*)$/, /k+/i, /k+/iu, /\w+/iu,
  /[^a-z]+/i, /x+?/, /(?:ab|cd)+e/, /a(?=b)/, /a(?!b)\w/, /a{2,3}/, /ab?$/m, /[\d-x]/,
  /\x41B\cJ/, /(?:)/, /a{0}b/, /[^]/, /[\uD800-\uDFFF]/u, /\u{1F600}+/u, /.+/,
  // Look-behind, word boundaries and multiline ^, against the regex in findAll (abutting matches).
  /^a/m, /^\w+/gm, /\Bx\B/, /\b\w+\b/iu, /\bk/iu, /(?<=ab|cd)x/, /(?<=a|bc)d/, /(?<!^|\s)x/, /\d+\b/, /[^\w]+\Ba/, /(?<!\d{2})x/, /(?<=\b)a/, /(?<=^|,)\w/m,
  /(?<=a(?=b))b/, /(?<=\u{1F600})x/u, /(?<=[^]{2})a/, /x(?<=x)/,
]

group('fromRegex translates where backtracking cannot matter', () => {
  for (const [re, reads] of TRANSLATES)
    it(`${re}`, () => {
      expect(fromRegex(re).describe()).toBe(reads)
    })

  for (const re of [...TRANSLATES.map(([r]) => r), ...MORE])
    it(`${re} agrees with the regex on generated inputs`, () => {
      expect(differential(re, fromRegex(re), inputsFor(re.source, re.flags, 300, 7))).toEqual([])
    })

  for (const re of [...TRANSLATES.map(([r]) => r), ...MORE])
    it(`${re}: its toCode() builds a pattern that agrees too`, () => {
      const code = fromRegex(re).toCode()
      const built = new Function('pattern', `return ${code}`)(pattern)
      expect(differential(re, built, inputsFor(re.source, re.flags, 100, 3))).toEqual([])
    })

  it('accepts a source string and flags', () => {
    expect(fromRegex('^a+$', 'i').matches('AaA')).toBe(true)
  })
})

/** Each refusal: the regex, its code, and a phrase from the reason. */
const REFUSES: [RegExp, RefusalCode, RegExp][] = [
  [/\d+5/, 'repetition-backtracks', /giving some back/],
  [/(?:ab|a)c/, 'alternation-backtracks', /both start with a/],
  [/(?:|a)b/, 'alternation-backtracks', /can match nothing/],
  // A lookbehind looks back a SET distance, or it would scan: one of varying length is refused.
  [/(?<=a+)b/, 'lookbehind', /different lengths/],
  [/(?<=a|b+)d/, 'lookbehind', /different lengths/],
  // \w*\b is NOT \w+\b: with no word characters taken, the boundary can face the other way.
  [/\w*\b(?=\w)/, 'repetition-backtracks', /giving some back/],
  [/\w+\B\w/, 'repetition-backtracks', /giving some back/],
  [/(?<=(a))b/, 'capture-in-lookahead', /lookbehind/],
  [/(a)\1/, 'backreference', /memory/],
  [/(\d)+/, 'capture-in-repetition', /LAST repetition/],
  [/(?=(a))a/, 'capture-in-lookahead', /lookahead/],
  [/(?:a*?b)+c/, 'lazy', /later retry/],
  [/(?:ab)*?c/, 'lazy', /one character class/],
  [/(?:a?)*/, 'empty-repetition', /can match nothing/],
  [/é/i, 'caseless-non-ascii', /Unicode case tables/],
  [/\p{L}/u, 'unicode-property', /property tables/],
  [/a/y, 'unsupported-flag', /sticky/],
  // Greedy .* before a literal means the LAST one, which until() is not (from-regex.md says so).
  [/a.*;/, 'repetition-backtracks', /giving some back/],
]

group('fromRegex refuses what would need backtracking (or what Pattern lacks), saying why', () => {
  for (const [re, code, why] of REFUSES)
    it(`${re}: ${code}`, () => {
      let error: unknown
      try {
        fromRegex(re)
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(RegexRefusal)
      expect((error as RegexRefusal).code).toBe(code)
      expect((error as RegexRefusal).message).toMatch(why)
    })

  it('every method a suggestion names is a real method (it is code the author will type)', () => {
    for (const [re] of REFUSES) {
      let suggestion = ''
      try {
        fromRegex(re)
      } catch (e) {
        suggestion = (e as RegexRefusal).suggestion
      }
      for (const [, name] of suggestion.matchAll(/([a-zA-Z]+)\(/g))
        expect([re, name, typeof (pattern as any)[name!]]).toEqual([re, name, 'function'])
    }
  })

  it('a refusal says where in the source', () => {
    try {
      fromRegex(/abc\d+5/)
    } catch (e) {
      expect((e as RegexRefusal).at).toBe(3)
    }
  })
})

group('the differential check catches a wrong translation', () => {
  it('possessive digits are NOT /\\d+5/, and the check says so', () => {
    const wrong = pattern.digits().text('5')
    expect(differential(/\d+5/, wrong, inputsFor('\\d+5', '', 100, 1)).length).toBeGreaterThan(0)
  })
})
