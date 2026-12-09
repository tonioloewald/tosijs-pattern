# Changelog

## [Unreleased]

## [0.1.1] - 2026-12-09

A hardening release. 0.1.0 said a pattern could be accepted from someone you do not trust and
run under a step budget. Review found that the budget covered the engine's matching loop and
nothing else: a pattern could make one step arbitrarily expensive, and reading a pattern,
reporting a failure, describing it and building a replacement did work no step counted, some of
it without bound. This release makes the claim true and says exactly what it covers
(DECISIONS.md, "What the budget covers"). The aim is unchanged: the regex uses people actually
have, made clearer and safe to run, under ceilings no sensible pattern meets.

The library is 28.7 KB gzipped (0.1.0: 19.9 KB): the validator every pattern now passes, the
limits, and the translator's accounting.

### Changed (breaking, towards the budget meaning what it says)

- **What a pattern may hold is bounded** (`LIMITS`, exported from the package and frozen). A
  delimiter (a quote, an opening or closing delimiter, an escape) is at most 64 UTF-16 code
  units; `balanced` skips at most 8 quote characters; a capture or column name is at most 100; a
  pattern nests at most 200 deep, and written out is at most 1,000,000 nodes and 16,000,000
  characters of text, a piece used in two places counted twice in both. `p = pattern.oneOf(p, p)`
  doubles them each time, and the nineteenth is refused: such a pattern could be run and could
  not be described or saved. Text is every string in the pattern (so one literal is at most
  16,000,000 characters, where it had no limit) and sixteen for each range of a character
  class. The cost is real: a grammar unrolled by reusing a piece (a JSON-like value 16 levels
  deep, which 0.1.0 built) is refused, and so are a choice of more than a million options and a
  long literal used many times over. Every way of making a pattern holds to the same six, so
  whatever is made reads back from its own JSON. Match a
  longer marker as text, which is charged by its length: `pattern.text(open)…until(close)`.
- **Every pattern comes in by one door.** `new Pattern(node)` now reads and validates what it is
  given exactly as `fromJSON` does, and is built from what the validator returns: a node of the
  wrong shape, a field of the wrong type, a name that is not an identifier, or anything past a
  limit is refused WHEN THE PATTERN IS MADE, with the path (it was checked in part, on first
  use). The builder and `fromRegex` make their patterns the same way, so a builder call can
  now be refused with a path (`$.item: nested deeper than 200`). The objects you pass are left
  alone (they were frozen in place). A pattern saved from 0.1.0 with a delimiter over 64 is
  refused by `fromJSON`. For a node written by hand, `new Pattern(node)` now does what
  `fromJSON` does:
  - a flag (`caseless`, `negated`, `after`, `trailing`) is `true`, or `false`, `null` or absent;
    anything else (`1`, `0`, `'yes'`) is refused by both. In 0.1.0 `new Pattern` took any truthy
    value as on, and `fromJSON` dropped whatever was not `true`;
  - a range written backwards (`[122, 97]`) is refused by both. In 0.1.0 `new Pattern` kept it,
    and it matched nothing, while `fromJSON` turned it round: JSON written by another program
    with a pair backwards read in 0.1.0 and is refused now (nothing 0.1.0 built wrote one);
  - `repeat` needs its `max`, a number or `null`; a class needs a range; a sequence an item; a
    choice two options;
  - ranges are sorted and merged, fields the library does not know are dropped, defaults are
    filled in, and the fields come back in one order.
- **A replacement's output counts as steps**: one a character and one a piece, and a template's
  length once when it is first read. A replacement that is neither a string nor a function is
  refused (it was converted, or ran the count backwards). `replaceAll` and `replaceFirst` can now end in
  `PatternBudgetError` when what they would build is larger than the budget allows. They run the
  pattern's own search, so a subclass that overrides `find` or `findAll` no longer changes them.
- **Some step counts rise**, so a call that just fitted its budget can now exceed it:
  `number()` and `integer()` count one more step for an attempt that fails after a `-`, and a
  `columns` row (fixed-width or delimited) counts one more step a column.
- **`fromRegex` reads at most 100,000 characters and 200 levels of nested groups**, and refuses
  past them, or when the pattern a regex becomes would nest deeper than 200, or when
  translating it is too much work (a very large set under the `i` flag, many different times),
  or for a repetition count that is not a safe integer (`a{99999999999999999999}` became a
  pattern that could not be saved), or when the pattern it becomes is over a million nodes
  written out (eighteen lazy quantifiers in a row: each writes what follows it twice), with the
  code `too-large`. A group name a capture cannot have is refused with the code
  `capture-name`: `__proto__`, a name over 100 characters, and a name that is not ASCII
  (`(?<café>…)` worked in 0.1.0; a capture's name is an ASCII identifier everywhere else).
  `RefusalCode` has those two new members.
- **`fromRegex` and lazy quantifiers.** One inside a lookbehind is read as greedy, which means
  the same there, and a lookbehind whose length then varies is refused: `(?<=abc*?)` was
  translated as `(?<=ab)`, which misses the position after `abc`. A lazy capture is refused
  wherever any capture is, with the same code: after something else in a lookahead
  (`(?=x(a*?))`, `(?=(a*?)b)`) or a repetition (`(?:x(a+?))+`), where 0.1.0 returned a pattern
  that threw on first use, and in a negative lookahead (`(?!x(a*?))a`), where 0.1.0 returned
  one that worked and kept no capture. A long row of lazy quantifiers is refused in at
  most a fifth of a second: each writes what follows it twice, so the most that fit in a row
  is 15 to 19 with nothing after them, by kind, and fewer the more text follows (12 before
  2,000 characters, 7 before 90,000) (0.1.0 took time and memory that doubled with each: 22 in a row, 2 s and 2.7 GB).
  For a regex refused for more than one reason, the reason reported can differ from 0.1.0's.
- **Where several captures clash, the refusal may name another of them.** A pattern in which
  more than one name would be recorded twice is refused as before; which of those names the
  message gives can differ from 0.1.0.
- **A character class given as more than 1,000,000 ranges is refused before they are read**,
  even if they would merge into a few. (A class holds at most 557,056 once merged.)
- **`fromRegex` and group names.** Two groups that can both match under one name
  (`(?<n>a)(?<n>b)`, which is not a valid regex but is a valid string) were returned as a
  pattern that threw on first use, and are refused with `capture-name`. So is a group NAMED
  like the number of a group with no name (`(a)(?<$1>b)`, `(a)|(?<$1>b)`: the unnamed group is
  `$1` too). In a sequence 0.1.0 returned a pattern that threw; in a choice it returned one
  that reported the named group where the regex's own group 1 is unset. A group named for its
  own number, or for no group's (`(?<$1>a)(b)`, `(?<$3>a)(b)`), is still only a name.
- **A pattern is recognised by having been made by this library**, not by its prototype: an
  object that only looks like one is not accepted as a piece, and a subclass that overrides
  `node` does not change what the pattern runs.
- **A range string is at most 100,000 UTF-16 code units** (`charIn`, `charsIn`, `charNotIn`,
  `charsNotIn`). A longer one is refused before it is read; it took 270 bytes a character to
  read, and a set with more ranges than that can be given as a node. `toCode()` holds to the
  same number: it writes a class with the spelling in its label (`one of a-f0-9`) only when
  the label is short enough to be a range string, and from the ranges otherwise (it read any
  label, so a class with a sixteen-megabyte label took 1.7 s and 3 GB to write as code, in
  0.1.0 as well).
- A refused pattern throws the same error object each time it is used.
- **The engine it needs** is now stated: Node 16.9, Chrome 93, Firefox 92 or Safari 15.4, for
  `Object.hasOwn`, `Array.prototype.at` and `#field in object`. 0.1.0 used the first two as
  well (`at` in `.as()` and in a failed parse's message, `hasOwn` in a replacement template),
  so this is the floor it had, written down in `package.json` (`engines`); only
  `#field in object` is new, and it is the oldest of the three.
- Messages say less at length. A parse error's message names up to 12 of the things it expected
  and counts the rest (`error.expected` still lists them all); a long literal or label is shown
  by its start, and any expectation is cut at 300 characters; `fromJSON`'s "unknown kind" and a
  bad template's "unclosed {" show the start of what was wrong, not all of it; `as()` and
  `columns()` show the start of a bad name (and the kind of a value that is not a string, a
  number or a boolean); a replacement that names a capture the pattern
  has not shows the start of the name and the first eight captures, and counts the rest; a look-behind refusal and a missing column
  separator describe a piece only if it is small (64 nodes and 2,000 characters of text), cut
  at 300 characters, and name a larger one by its kind ("and oneOf varies", "sequence before
  b").

### Fixed

- **A step is a bounded amount of work.** Each of these let a pattern make one counted step
  cost as much as it liked:
  - a delimiter, which the engine tests at every position it scans, and `balanced`'s quote
    characters, which it looks each character up in;
  - the columns of a fixed-width row, all visited for nothing when a line ends early;
  - the message of a failed check, built again at every failure from the pattern's own text (a
    long literal in a look-behind, a long label, a separator's description);
  - captures, copied again by every capture and every sequence above them.
- **Two worst cases are smaller.** A character class of 200,000 ranges cost 860 ns a character
  on Bun (a search through a list of pairs) and costs 100 (one flat table). The line and column
  of a failed `parse` are found in one pass, which is several times quicker than before on text
  that is mostly line breaks and several times slower on ordinary text (about a nanosecond a
  character, once).
- **Reading a pattern is linear in what is given.** It was exponential for a look-behind over
  nested choices (about 2 KB of JSON took hours in `fromJSON`) and for a sub-pattern used in two
  places at each level (`p = pattern.oneOf(p, p)`), and quadratic in a sequence's captures. A
  pattern that contains itself is refused.
- **The first use of a pattern keeps nothing but the pattern.** The check that two captures of
  one name are not both recorded remembered a set of names on every node, a copy at each level
  of nesting: 200,000 captures under 195 levels took 2 s and held 2.4 GB, and 370,000 killed
  Node. (0.1.0 kept nothing, and was slower still: 20,000 did not finish in three minutes.) It
  takes 0.1 s now and keeps nothing.
- **`toCode()` of nested labels** compared a labelled piece with each named piece by writing
  both out as JSON: 199 labels around 900,000 nodes took over half a minute, in 0.1.0 as well.
  It compares shapes and stops at the first difference. A quoted string is written a chunk at
  a time (it was a character at a time: thirty bytes a character until joined, so `toCode()`
  of sixteen million characters needed a gigabyte). `describe()` and `toCode()` no longer copy
  a long piece once for every level it is nested: that was three seconds, 198 levels down.
- **Reading many patterns stays as fast as reading one.** What the library works out about a
  node is kept on the node, in a private field nothing outside the library can read or write,
  not in tables shared by every pattern in the process, which slow down on V8 once they hold a
  few million entries.
- **A node of the wrong type could switch the budget off.** A literal whose `text` was an object
  with a `length` ran the step count backwards or stopped it counting.
- `number()` and `integer()` charge each character as they read it. They charged after the scan,
  so a long run of digits was read whole whatever the budget.
- The builder had no depth limit: a pattern nested about 1,000 deep was a `RangeError` from the
  engine.
- `fromRegex` translated the inside of a look-behind with options twice at each level, searched
  the whole source for every `\k`, overflowed the stack on a very long group, compared every
  pair of an alternation's options (a second for 5,000), joined their sets one at a time (25 to
  38 s for 20,000 options that do not merge), and looked at every character of a large set
  under the `i` flag each time the set appeared. The work it does is now counted, so a shape
  that would be slow is refused (`too-large`) instead of run: 2,000 optional items in a row
  whose first characters all differ, or a 90,000-character regex inside 43 nested repetitions.
  Of 6,500 regexes from real code, the most any that translates needed was 3,499 of the
  4,000,000 allowed.
- `fromRegex` held a copy of a set of characters for every position of a sequence: 300 MB for
  1,900 lookaheads before a class of 2,000 characters, so a process with a small heap was
  killed, with no error to catch. Sets are shared now, and those regexes run in a 64 MB heap.
- `fromRegex` made a character class with no ranges for `[]` and for a lazy `[^]` (`[^]*?x`): a
  node no pattern may hold, whose JSON `fromJSON` refused and whose `toCode()` did not run. An
  empty class is now a piece that never matches, a lazy `[^]` is `until(x)`, and an option that
  can never match is left out of a choice.
- A `quoted` value is built from slices of the input, joined once (it was built a character at a
  time).

### Added

- **`meter`**, an option on every operation: an object of yours (`{ steps: 0 }`) that the call
  adds its steps to, however it ends, a budget error included. `parse` already reported its
  steps; `matches`, `find`, `findAll`, `occursIn`, `replaceFirst`, `replaceAll` and `split` did
  not, so a caller that bills for work could not. A meter the call could not add to is refused
  before the call runs.
- `LIMITS`: the six numbers above.
- `scripts/step-cost.mjs`: what a step costs, and what reading a pattern costs, on the hostile
  shapes the reviews found, on Bun and on Node.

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
