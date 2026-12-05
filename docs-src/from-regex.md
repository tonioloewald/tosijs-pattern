<!--{"parent": "Guide", "order": 20, "description": "fromRegex(): translate a regex into an equivalent pattern where that is provable, or refuse it with the reason. With the numbers over real code."}-->

# From regex

**Status: built (2026-11-03).** `fromRegex()` translates a regex where it can prove the result
is equivalent, and otherwise **refuses it, with the reason**. Over tjs-lang's own source, **84%
of regexes translate, and every translation agrees with its regex** on generated inputs (64% of
a large `node_modules`). Since look-behind arrived (2026-12-05), nearly all that is left is
backtracking. The numbers are in `reports/from-regex-2026-12-05.md`.

```js
import { fromRegex } from 'tosijs-pattern'
import { show } from 'tosijs-pattern/demo'

const version = fromRegex(/^v(?<major>\d+)\.(?<minor>\d+)$/)
let refusal
try {
  fromRegex(/\d+5/)
} catch (e) {
  refusal = `${e.code}: ${e.message}`
}
show(preview, {
  'version.toCode()': version.toCode(),
  'version.describe()': version.describe(),
  "version.parse('v2.13').captures": version.parse('v2.13').captures,
  'fromRegex(/\\d+5/) is refused': refusal,
})
```

`toCode()` writes the translation as the chain that builds it, so a regex comes back as code
you can read, paste, and keep. A translation has the regex's SEARCH semantics (`find`, `findAll`, `replaceAll`, …). Unnamed
groups capture as `$1`, `$2`; named groups by name. A refusal is a `RegexRefusal` with a stable
`code`, the offset `at` in the source, and a `suggestion`. Pattern reads code points, so a regex
WITHOUT the `u` flag (which reads UTF-16 units) can differ on characters beyond the BMP, and
nowhere else.

People, and language models especially, write regex fluently. So the plan is to keep accepting
regex as INPUT while only ever running Pattern. A host (the tjs-lang AsyncJS VM is the first)
takes a regex literal, translates it at compile time, and runs the result. A regex that cannot be
translated faithfully never runs; the author gets a message that names the problem and the
Pattern piece to use instead.

## Why translation is not just syntax

Regex backtracks; Pattern does not. Syntax maps one-to-one, but the meaning only matches when the
backtracking could never have changed the outcome:

- `\d+5` on `"1235"`: the regex gives back the 5 and matches; `pattern.digits().text('5')`
  does not.
- `a|ab` followed by `c`, on `"abc"`: the regex tries `ab` after `a` fails later; `oneOf('a',
  'ab')` does not.

So the translator proves, per site, that possessive and ordered semantics give the same answer,
and refuses when it cannot. The proof is a local check:

1. **A repetition** is safe when nothing that can follow it can start with a character it could
   have consumed (the "first set" of what follows does not overlap the repeated item's). `\d+-`
   is safe (a digit is never a `-`); `\d+5` is not.
2. **An alternation** is safe when no option can match where an earlier one already matched a
   prefix of it (in practice, when their first characters differ, or the longer comes first,
   which the translator can reorder only when that is provably equivalent).
3. **A lazy repetition** before what follows it, `.*?X`, becomes `.until(X)`: the same match,
   with no retrying. (Greedy `.*X` is refused: it means the LAST `X`, which `until` is not.)
4. Anything else is refused: "`\d+5`: the repetition can consume what follows it, so this regex
   only matches by retrying. Say where the digits stop: …".

**Not built yet** (#3767): naming the structure a regex spells out by hand, so that
`"(?:[^"\\]|\\.)*"` comes back as `.quoted('"', { escape: '\\' })` and `[^,]*(?:,[^,]*)*` as
`.listOf(…, { separatedBy: ',' })`. Today both translate, faithfully, as the alternation and
repetition they are written as.

## The rest of the mapping

| Regex | Pattern | Notes |
| --- | --- | --- |
| `(?=x)`, `(?!x)` | `ifFollowedBy`, `ifNotFollowedBy` | direct |
| `(?<=x)`, `(?<!x)` | `ifPrecededBy(x)`, `ifNotPrecededBy(x)` | when `x` always matches the same number of characters, which is exact: every way it can match starts that far back. `(?<=^\|,)` becomes one check per option. One of varying length (`(?<=\d+)`) is refused: looking back an unknown distance is a scan, the ReDoS surface this library exists to avoid |
| `\b`, `\B` | `wordBoundary()`; `\B` as the two same-sided cases | `\w+\b` translates: possessive `\w+` ends where `\b` holds, and giving a character back would put the position between two word characters |
| `\1`, `\k<n>` | refused | backreferences are memory, not matching; 3% |
| lazy `*?`, `+?` | `until(…)` before what follows; at the very end, the fewest it may take | 7% |
| `i` flag | `anyCase` / both-case ranges | |
| `m` flag | `$` becomes "if followed by a line terminator, or the end"; `^` "if not preceded by anything but a line terminator" | JavaScript's line terminators include `\u2028`/`\u2029`, and it breaks inside `\r\n`, so this is not `lineStart()` |
| `s` flag | `anyChar()`; without it, `.` is `charNotIn` the line terminators | |
| `g` flag | the operation (`findAll`, `replaceAll`) | |
| `y` flag | refused (`unsupported-flag`) | for a match at one position, use `p.find(input, { from })` and check where it starts |
| `u` flag | always on: code points | |

## What it found

Before and after look-behind (2026-12-05), over the same corpora (tjs-lang at `d38ce832`):

| Corpus | Regexes | Translated before | Translated now (all agree) | Refused: backtracking | Other |
| --- | ---: | ---: | ---: | ---: | ---: |
| tjs-lang's source | 1,232 | 70.1% | 83.8% | 14.9% | 1.4% |
| a large `node_modules` | 5,383 | 53.3% | 64.3% | 30.4% | 5.3% |

Refusals for looking behind went from 17.4% and 26.4% to 0.2% and 0.0%. Some of those
regexes now meet a backtracking refusal they had been hiding behind, so backtracking's share
grew. Some of it is the check being local: `(?!(?:instanceof|in|of)\b)` is refused because two
options start with `i`, though the longer is first. Proving such orderings safe is next.

## Before measuring: what regexes use

A census of the 7,926 distinct regex literals in a large `node_modules` (2026-11-02; mostly
developer tooling, so lexer-heavy) found: quantifiers in 76%, character classes 60%,
alternation 45%, capture groups 40%, lookahead 15%, lazy quantifiers 7%, backreferences 3%,
lookbehind 0.5%. Only about 13% were simple enough for plain string methods.

That population is not the one that matters most. `scripts/from-regex-report.ts <dir>` reports,
over any tree, what share translates and why the rest is refused; the table above is its output
over tjs-lang and that `node_modules`. The third corpus, the regexes language models write for
typical agent tasks (extract fields, validate a date or an email, split records), is still to be
collected (#3749).

Every translated regex is checked by a DIFFERENTIAL test: the regex and its translation run on
generated inputs, and must agree on every one. That test is the only place the host `RegExp` is
allowed.

## Pattern as a way to understand regexes

The translator gives something useful even where no one runs the result: **any regex, written
as code you can read.** `toCode()` gives the chain, which is often the clearest reading of all,
and `describe()` reads it aloud:

```js
import { fromRegex } from 'tosijs-pattern'
import { show } from 'tosijs-pattern/demo'

const email = fromRegex(/^(?:[a-z0-9._]+)@[a-z0-9-]+(?:\.[a-zA-Z]+)+$/)

show(preview, { 'email.toCode()': email.toCode(), 'email.describe()': email.describe() })
```

Where a regex is refused, the refusal is the explanation: where it would backtrack, and what it
was standing in for. That is an explainer for the regexes people inherit, review, and copy from
answers they do not understand: the same audience the "Regexes are Hard" survey found (70% of
developers say regexes are less readable than other code). It wants a page on the doc site where you paste a regex and see its chain, its description,
and its railroad diagram.
