# Changelog

## [Unreleased]

### Changed (breaking, towards the budget meaning what it says)

- **What a pattern may hold is bounded** (`LIMITS`, exported from the package). A delimiter (a
  quote, an opening or closing delimiter, an escape) is at most 64 UTF-16 code units, `balanced`
  skips at most 8 quote characters, and a capture or column name is at most 100.
  - The builder and `fromJSON` refuse past them where the pattern is made, `fromJSON` with the
    path. `fromRegex` refuses a longer group name with the code `capture-name`.
  - Every pattern is also checked when it is FIRST USED, so one built from nodes directly
    (`new Pattern(node)`) is refused there, and so is a name that is not an identifier.
  - A pattern saved from 0.1.0 with a longer delimiter is refused by `fromJSON`. Match a longer
    marker as text, which is charged by its length: `pattern.text(open)…until(close)`.
- **Some step counts rise**, so a call that just fitted its budget can now exceed it:
  `number()` and `integer()` count one more step for an attempt that fails after a `-`, and a
  fixed-width `columns` row counts one more step a column.
- A long literal in an error message is shown by its first 60 characters and its length.

### Fixed

- Three things a pattern supplies could make ONE counted step cost as much as the pattern
  liked, so the step budget did not bound the work:
  - a delimiter, which the engine tests at every position it scans, and `balanced`'s quote
    characters, which it looks each character up in (the limits above);
  - the columns of a fixed-width row, all visited for nothing when a line ends early (each
    column is now a step);
  - the message of a failed check, built again at every failure from the pattern's own text: a
    long literal in a look-behind, a long label, a separator's description (each is now built
    once per node).
- `number()` and `integer()` charge each character as they read it. They charged after the
  scan, so a long run of digits was read whole whatever the budget; the budget error now reports
  the budget plus one.
- Less work for the same results: a sequence no longer copies every earlier capture again for
  each item, and a repetition whose items cannot capture keeps nothing per item.

### Added

- **`meter`**, an option on every operation: an object of yours (`{ steps: 0 }`) that the call
  adds its steps to, however it ends, a budget error included. `parse` already reported its
  steps; `matches`, `find`, `findAll`, `occursIn`, `replaceFirst`, `replaceAll` and `split` did
  not, so a caller that bills for work could not. A meter the call could not add to (frozen, or
  with no number in `steps`) is refused before the call runs.
- `LIMITS`, the three numbers above, frozen.

## [0.1.0] - 2026-12-08

The first release. Reviewed before the tag: `reviews/0.1.0-pre-release.md` (its blocker and
every major fixed; the rest filed).

### Licence

- Licence: Apache-2.0 for the code, CC0 1.0 for docs and other content, CC BY 4.0 for the logo
  (`LICENSE`, `LICENSE-CONTENT`, `LICENSE-LOGOS`; practices/licensing.md). The repository was
  MIT before release, and code from before that change stays available under MIT.

### Added

- The core: a fluent CHAIN from one import, `pattern.start().digits(3).text('-').end()` (nouns,
  verbs, `.as()` captures, and the structure regex cannot express: `until`, `quoted`,
  `balanced`, `listOf`), a PEG engine with no
  backtracking and a step budget, `describe()` (a pattern read aloud), validated
  `toJSON`/`fromJSON`, and the operations `matches`, `parse`, `find`, `findAll`, `occursIn`,
  `replaceFirst`, `replaceAll`, `split`.
- `fromRegex()`: a regex in, an equivalent pattern out, or a `RegexRefusal` with a coded reason,
  the place in the source, and what to write instead. It translates only where it can prove that
  possessive repetition and ordered choice give the regex's answer, and turns a lazy `C*?` before
  the end of the regex into `until`.
- Every capture keeps its matched text as well as its value (`texts` on a match and a parse
  result). Replacement templates insert the text: `$3.50` → `'{amount} USD'` gives `3.50 USD`.
- Two more captures that were silently lost are now errors that say what to write: a name
  recorded twice in one scope (the second overwrote the first), and a capture inside
  `until()`'s stopping point.
- `find`, `findAll` (and so `replaceAll`, `split`, `occursIn`) step one whole code point at a
  time: they no longer try a match in the middle of a surrogate pair. Found by `fromRegex`'s
  differential check on `/[\uD800-\uDFFF]/u`.
- `toCode()`: any pattern written as the chain that builds it, so `fromRegex(re).toCode()` gives
  a regex back as readable code.
- `lineStart()` and `lineEnd()` agree with `lineBreak()`: a line break is `\r\n`, `\n` or `\r`,
  never the middle of a `\r\n`. Before, `lineStart()` ignored `\r`, so a file with `\r` line
  endings had one line, and `lineEnd()` matched between the `\r` and `\n` of a `\r\n`.
- `restOfLine()`, and `indentedBlock()`: the lines after this one indented deeper than it (a
  Python body, a Markdown list item's continuation), dedented as its value so it parses again.
- `columns()`: a row of named columns, fixed width (`[{ name, width }, …]`, values trimmed) or
  delimited (`[names], { separatedBy }`), with the row as its value. `lines(row)`: one row per
  line, its value the list. `listOf(…, { trailing: true })` allows a final separator.
- `startAt(p)` / `startAfter(p)`: a pattern's first step, skipping to (or past) the first `p`;
  the match, its text and its value begin there. `pattern.startAfter(pattern.lineBreak()).lines(rows)`
  is a table's rows after its header line. For a search it is the usual use of a lookbehind:
  `pattern.startAfter('$').number()` finds numbers without their `$`; it stays linear.
- A doc site (tosijs-ui) whose examples run live in the page.

- Look-behind: `ifPrecededBy(p)`, `ifNotPrecededBy(p)` (regex `(?<=p)`, `(?<!p)`) and
  `wordBoundary()` (`\b`). `p` must always match the same number of characters: the check looks
  back exactly that far, once, so its cost is set by the pattern and never by the text. That is
  what keeps look-behind from being a new ReDoS surface: the builder, `fromJSON` and the
  first-use check all refuse a look-behind whose length varies, saying what to write. Two new
  node kinds, `precededBy` and `notPrecededBy`.
- `fromRegex()` translates `\b`, `\B`, `^` with the `m` flag, and fixed-length lookbehind
  (`(?<=^|,)` as one check per option). Over tjs-lang's source 84% of regexes now translate (from
  70%), 64% of a large `node_modules` (from 53%), and none disagree with its regex
  (`reports/from-regex-2026-12-05.md`). The refusal codes `word-boundary` and
  `multiline-start` are gone.

### Safety

- Every scan the engine does is charged to the step budget, and a test fails on any loop that
  is not. Search (`find`, `findAll`) is not linear yet for a pattern that scans ahead from any
  start (a leading `until` or repetition): on text where it fails that is quadratic, and ends in
  a `PatternBudgetError`, never a hang.
- Replacement templates name only the pattern's own captures, and `__proto__` cannot name a
  capture or a column.
