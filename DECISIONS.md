# Decisions

What is settled, and why. Re-open one only with new evidence, and say what the evidence is.

## A standalone library with zero dependencies (owner, 2026-10-03)

Its own repo and npm package, used first and hardest by us: in code edits (a skill shared across
repos), in tjs-lang's compiler, then as AsyncJS's matching builtin. tjs-lang board #2813.

## A declarative builder, not an imperative scanner (2026-10-03)

The first design (tjs-lang `docs/scanner.md`) was a cursor with `skip`/`take`/`takeUntil`. A
declarative tree is better here: it is data (serializable, inspectable, safe to accept), its
cost is a property of the engine rather than of user code, and it reads as a description.

## A fluent chain, one import (owner, from the start; enforced 2026-11-03)

```js
import { pattern } from 'tosijs-pattern'
pattern.start().digits(3).text('-').digits(4).end()
```

The owner asked for a fluent builder from the first design (tjs-lang `docs/pattern.md`: "a
grammar built as DATA by a fluent builder"). It was built as free functions
(`sequence(start, times(3, digit), '-', …)`) instead, which the owner rejected (2026-11-03):

- **The code should read like the description without relying on it.** A chain reads in the
  order it matches, the way `describe()` prints it.
- **Import is simple.** Free functions need every symbol named in the import before you can
  write the expression, so you go back and forth between the two, and they fill the local
  namespace with common words (`digit`, `end`, `number`, `start`).
- **Autocomplete works**: `pattern.` lists the whole vocabulary.
- **Less typing.**

So: `pattern` is the empty pattern, and every method returns a new one with a step added.
A singular noun is one character and a plural one or more, with a count (`digits(3)`,
`digits(2, 4)`, `digits(2, Infinity)`). `.as(name)` captures the step before it (it reads as
`describe()` prints a capture: "one or more digits as major"); `.group(p)` makes a chain one
step. Nesting starts another chain from `pattern`; there are no callbacks, so there is one way
to write it. The free functions are gone, not kept beside it (nothing was published).

**There is no `then`.** It is the natural name for "and next", but an object with a `then`
method is a thenable: `await pattern.digits()` would call it. `text()` and `group()` add steps.

`toCode()` writes any pattern as its chain, so `fromRegex()` gives back code to read and keep.

## PEG semantics: possessive repetition, ordered choice

A regex finds some matches only by retrying (backtracking), and its worst case is exponential.
Here repetition takes what it can and never gives it back, and `oneOf` takes the first option
that matches. Consequences, stated rather than hidden:

- `pattern.digits().text('5')` does not match `"1235"`.
- `pattern.oneOf('a', 'ab')` followed by more input does not retry `'ab'`. Put longer options first.

The owner's framing (2026-10-03): regex's worst features are workarounds for not being a parser.
Backtracking stands in for state or structure; a pattern that needs it has not said what it
means. So the structure gets names (`until`, `quoted`, `balanced`, `listOf`).

## Reading aloud is the test of every name (owner, 2026-10-03 and 2026-11-02)

Nouns are characters (`digit()`, `letters()`, `charIn('a-z')`); verbs take pieces
(`oneOrMore(p)`, `optional(p)`, `oneOf(a, b)`). No `plus`/`star`/`question`, no flags, no
modifiers that apply to "the next token" (`.as()` names the step BEFORE it, as a description
does). Drawing a railroad diagram from a pattern, or a pattern from a diagram, is mechanical:
one step per box.

## Strings are literal text

A string anywhere in a pattern (`text('a.b')`, `oneOf('yes', 'no')`) is that text. There is nothing to escape, so the escaping
mistakes of regex-in-a-string-in-a-heredoc cannot happen.

## Values

A capture records its piece's value: the matched text, unless the piece defines a better one.
`number()`/`integer()` give numbers; `quoted` and `balanced` give the inside; `listOf` gives a
list. A repetition gives its text, unless its items captured: then a list of their captures,
one per item. `optional` (at most one) is not a list: its captures are simply there or absent.

## Templates insert a capture's matched text (owner, 2026-11-03)

`replaceAll('$3.50', '{amount} USD')` gives `3.50 USD`, not `3.5 USD`: a template is about text,
and converting a number back to text loses how it was written. Each capture keeps both its
value (`captures`) and its text (`texts`); a replacement function sees both.

## A capture that would be lost is an error

A capture inside a repetition that nothing captures would have nowhere to go (each item has its
own). Rather than keep the last one, as regex does, or drop them silently, using such a pattern
throws, naming the capture and showing what to write. Likewise a capture inside
`ifFollowedBy`/`ifNotFollowedBy`, which match nothing, or inside `until`'s stopping point, which
`until` does not consume.

Likewise a name recorded twice in one scope (`pattern.digit().as('a').letter().as('a')`, or a
capture around one of its own name), where the second would overwrite the first. `oneOf`
options may share a name, since only one is recorded: that is how to say "either way, call it
`a`". Each item of a captured repetition is its own scope.

## Look-behind looks back a set distance (owner's go-ahead, 2026-12-05)

The owner asked whether look-behind could be added without becoming a new DoS surface. It can,
on one condition: what it looks for always matches the same number of characters
(`fixedWidth`). Then a check walks back exactly that many characters and matches once, so its
work is a constant of the pattern, and a search stays linear in the text. A look-behind of
varying length would have to try every start before the position: a scan per position,
quadratic in a search. That is refused everywhere a pattern can come from (the builder,
`fromJSON`, `new Pattern` on a hand-built node), with what to write instead. Inside a
look-behind, a lookahead must be fixed-length too, so nothing in it scans without bound.

Exactness for the translator: if every way `x` can match has the same length, every match ending
here starts at the same place, and every choice inside it ends at the same place, so the first
success is as good as any. A regex lookbehind and `ifPrecededBy` then agree. (Most engines,
Python's and PCRE's among them, restrict lookbehind the same way.)

Measured as the work-counting tests do: searches with look-behinds stay at a constant number of
steps per character as the text grows twentyfold, and making the engine scan back instead
turns those tests red.

## No RegExp in the library

Character sets are sorted code-point ranges with binary-search membership. `whitespace` is
JavaScript's `\s` written out as data and checked against `\s` over the whole BMP in a test.

## `letter` is ASCII for now

Unicode letters need the Unicode tables. Those must come in as generated data with a freshness
test, not as a `\p{L}` RegExp call. Until then `letter` says what it does.

## Patterns are values

Every method returns a new frozen pattern; nodes are frozen all the way down.

## A step budget on every call (default 10 million)

Every node visit and every character a loop consumes is one step. Exceeding the budget throws
`PatternBudgetError`. The caller chooses the worst case; in tjs-lang's VM the steps will be fuel.

## What the budget covers (2026-12-08)

"Run a pattern from someone you do not trust, under a step budget" is true only if every piece
of work a call does is either counted as steps or bounded some other way. 0.1.0 counted the
engine's matching loop and nothing else; six rounds of review of the fix found the rest.

**Who this is for.** The pattern is the thing not trusted: DATA, as JSON or as objects copied
from somewhere, or a regex source. Code that runs in your realm is another matter. It can
replace `Array.isArray` or import this package's files by path, and no library holds against
that; what the library does is give such code no shortcut of its own (no flag it can catch
open, no mark it can forge, no record it can reach).

The rules, each with the test or measurement that holds it (revised 2026-12-09):

1. **One door, and no other.** Every pattern is read by `admit` (`admit.ts`): `fromJSON`,
   `new Pattern(node)`, the builder and the regex translator alike. It checks every field's
   type, the closed set of kinds and `LIMITS`, reads each value once, and builds the pattern's
   nodes itself from what it read; a node it built before is taken as it is. There was a second
   route for nodes the library made itself, open while it built one, and code of the caller's
   that ran in that moment (a getter on an option, a proxy trap) could have a node of its own
   taken unread. The only nodes sealed without being read now are constants written in the
   source and the sequence that holds a pattern's steps; a test lists every such site
   (`admission.test.ts`). Because everything goes through the door, a limit cannot be something
   one route enforces and another does not, so whatever is made reads back from its JSON. That
   had a price worth knowing: the regex translator had been making nodes the door refuses (a
   class with no ranges), and its regexes were refused until it stopped.
2. **Reading a pattern is linear, because no budget covers it.** An object used in several
   places is admitted once and a cycle is refused; every analysis of a node (`fixedWidth`,
   `capturing`, its height, size and text, the skip check) is worked out once per node; depth
   is at most 200 for every pattern, since the engine and each check recurse once a level. A
   refused pattern is refused the same way again without re-checking. Held by COUNTING the work
   (`counted` in `nodes.ts`) at a size where the old behaviour is thousands of times the bound
   but still finishes, so a regression fails a test instead of hanging the run.
   **Linear in memory too, and in what is KEPT.** The check that no two captures of one name
   would both be recorded remembered, on every node, the set of names below it: each level
   above a capture held a copy of every name, so 200,000 captures under 195 levels held 2.4 GB
   after one use and a few more killed the process. It keeps nothing now. A piece with no
   capture in it is not entered; names are gathered into one set, the smaller poured into the
   larger, so a name is handled a few times however deep it lies; a piece that has captures is
   walked once for each place it is used, which rule 4 bounds.
3. **What is known about a node is kept on the node, where only the library can reach it.** A
   private field, put on the node by a class that returns the object it is given (`slot` in
   `nodes.ts`). Two earlier homes were wrong. Weak tables keyed by node slow sharply on V8 past
   about two million keys, and they were the whole process's: one three-million-node pattern
   took 15 s to read and 23 s more to use, and a hundred large ones slowed every pattern read
   after them. A property under a symbol is listed by `Object.getOwnPropertySymbols`, so anyone
   holding a node could mark an object of their own as checked, or change what the library
   believed about a real node. A test fails on any weak table in the source and on any key a
   caller can reach, and `scripts/step-cost.mjs` reads 200 patterns in a row and requires the
   last to cost what the first did.
4. **A pattern written out is at most 1,000,000 nodes and 16,000,000 characters of text**
   (`LIMITS.size`, `LIMITS.text`), a piece used in two places counted twice in both.
   `p = pattern.oneOf(p, p)` adds one node to the pattern and doubles what `describe()`,
   `toCode()` and its JSON write; forty of them could not be written at all. Nodes alone were
   not the measure of that: a million-character literal used in 400 options is 401 nodes and
   400 million characters (`describe()` took a second and 860 MB, `toCode()` killed the
   process, and seventeen lazy quantifiers before a few thousand characters did the same from a
   regex). Text is every string a node holds and sixteen characters for each range of a class,
   about what JSON writes. The two limits bound those three writers (under 0.7 s at either
   limit on the shapes measured), bound any walk of a pattern that forgets to remember what it
   has seen, and make "reads back from its own JSON" true of every pattern. Reading stops at
   the millionth object. A single literal is at most the text limit, where it had none. The
   limits refuse honest patterns too: with no
   recursion, reuse is how nesting is written, and a JSON-like value unrolled 16 levels deep is
   over the limit (0.1.0 built it). Limiting only the writing was the alternative; it would
   keep those and leave every later walk of a pattern to be got right one at a time, which is
   what failed twice.
5. **A step is a bounded amount of work.** What the engine tests at every position is short
   (`LIMITS`: a delimiter 64 units, 8 quote characters, a name 100); a scan charges each
   character as it reads it and a loop over what the pattern lists charges each item (a test
   reads the engine and fails on a loop with no charge; a comment saying a loop is "charged
   elsewhere" has been wrong once, so prefer the charge); a hit owns its captures, so they are
   added to in place and never copied per level; a character class of sixteen ranges or more is
   searched as one flat table of numbers. The last two change no result and no step count, so
   no test can see their cost: `scripts/step-cost.mjs` is what holds them.
6. **A failed check builds nothing, and a message never carries the whole of what it is
   about.** A failure's message is built once per node, bounded in length, and reused; a piece
   is described only when it is small (64 nodes and 2,000 characters of text, written out), cut
   at 300 characters, and named by its kind otherwise; a bad name is shown by its start, and a
   list of the pattern's captures by its first eight. (What can still be long is a refusal's
   PATH from `fromJSON`: 200 levels of it is two to three thousand characters.) (One
   literal of fifteen million characters in a look-behind made a refusal ninety million
   characters long.) (Counted in `limits.test.ts`.) A failed `parse` finds its line and column
   in one pass at about a nanosecond a character.
   **The writers are linear in what they write.** `toCode()` tells a named piece (`digit`,
   `restOfLine`) by its shape and stops at the first difference; it compared the JSON of the
   two, the whole inside of every label written three times, so 199 labels around 900,000
   nodes took over half a minute. `describe()` and `toCode()` put their pieces together by
   concatenation, not `join`, which copied a long piece once for every level above it (three
   seconds for the most text a pattern may hold, 198 levels down). A quoted string is written
   into a buffer and made into strings a chunk at a time: a list entry and a small string for
   every escaped character was 1.4 GB for sixteen million apostrophes. (One buffer for the
   module: one for each string made a million short strings five times slower than before.)
   `toCode()` reads a class's label as a range string, to write the author's spelling, only if
   it is short enough to be one: the builder's limit on range strings, kept here too.
7. **What a call builds besides the match is steps too.** A replacement's output is charged a
   step a character. The replacement is a string or a function: anything else with a `length`
   ran the count backwards.
8. **A front end is capped, and its work is counted.** `fromRegex` runs before any pattern
   exists. It reads at most 100,000 characters and 200 levels, refuses a count that is not a
   safe integer, and translates each part once. Reading and translating share one count of
   work (4,000,000 units at most), because the length of a regex does not bound what it asks
   for: 20,000 options that do not merge took 25 to 38 s in 0.1.0. What is counted is listed
   where the count is taken (`translate.ts`): a code point looked at under the `i` flag, a
   range of a set handled, each `first`, each part translated or stripped of its captures, each
   item a sequence is rebuilt from, the rest a lazy quantifier hands on, the sweep over an
   alternation's options (a tree over the points where ranges start and stop; a sorted list
   that was inserted into took a second for 49,990 options in order). A test pins what a dozen
   small regexes are charged, so a place that stops counting shows by name. The shapes found are fixed (that alternation takes 40 to
   100 ms and three units a character), and two are bounded another way:
   - optional items in a row whose first characters all differ, each adding to what may come
     next, are stopped by the count (1,400 translate, 2,000 are refused, in about 40 ms);
   - a row of lazy quantifiers, each of which puts what follows a level deeper and writes it
     twice, is refused on the way down at the depth no pattern may have (the most that fit in a row
     is 15 to 19 with nothing after them, by kind, and 7 before 90,000 characters; the longest row the source allows is refused in
     0.2 s). It was exponential in 0.1.0, and cubic in the first three rounds of this fix: 1,250
     in a row took 25 s and 3 GB to refuse, because what was stripped of its captures was copied
     again by each quantifier before it.
   The count also grows with nesting: a 90,000-character regex inside 40 nested repetitions
   fits and inside 43 does not. Real regexes are nowhere near it: of 6,500 from a
   `node_modules` tree, the most that any translating one needed was 3,499.
   **What it holds at once is bounded too, and was not.** What may come next is kept for every
   position of a sequence, and was a copy of a set at each: 1,900 lookaheads before a class of
   2,000 characters held 300 MB, 2,000 optional items 160 MB, and a Node with a 128 MB heap was
   killed inside `fromRegex` with no error to catch. Sets are never changed once made, so a set
   equal to the one it came from IS that one, and a union or an intersection reuses every
   range that comes through unchanged. `scripts/step-cost.mjs` runs each of those regexes in a
   Node with a 64 MB heap and fails if one does not finish (the most in use afterwards was
   58 MB, for a 100,000-character regex). Every refusal is a
   `RegexRefusal` with a code, and `fromRegex` runs the checks a pattern gets on first use
   before it returns one, so a pattern it returns can be used (a test runs a list of awkward
   regexes through both). What the count does not see is not bounded by it: this rule was
   written twice as "no regex can take long", and was wrong both times.

`scripts/step-cost.mjs` measures the hostile shapes, with a ceiling of 40 times a plain step and
2 s to read a pattern. On 2026-12-09 a plain step was 23 ns on Node 22 and 30 ns on Bun 1.4, and
the worst step cost 14 times that on Node and 7 times on Bun (a parse that keeps 480,000
captures; a 64-unit delimiter tested at every position is 12 times on Node, which compares
strings a unit at a time). Reading and first use of a 900,000-option
choice took 0.4 to 0.8 s, and of 200,000 captures 0.2 to 0.3 s; the shapes that were exponential
took a few milliseconds at most. Before: a 100,000-character delimiter cost 100 µs a step on
Node, and 2 KB of nested choices did not finish.

What is NOT covered, and is the caller's:
- **The count can pass `maxSteps` by the length of the one thing being charged when it stops.**
  A literal is charged whole before it is compared, and a replacement piece (a template, an
  inserted capture, what a function returned) before it is added. A run stops at most that far
  past its budget, never further. A caller that needs the bound exact allows for its pattern's
  longest literal and its longest replacement.
- **Memory a result holds.** A captured text is a slice of the input and keeps it alive, as a
  regex capture does. `findAll` keeps a record per match, about 200 bytes for each step it
  spends at worst: 2 GB at the default budget of ten million steps. A caller that bounds memory
  lowers `maxSteps`, and one that must not hold the input copies what it keeps.
- **Building a pattern with the builder.** Each call hands on every step so far, so a call
  costs time in proportion to the length of the chain it extends, and a chain of n calls costs
  n² (8,000 calls: half a second on Node and seven on Bun, where a frozen list is slow to copy;
  0.1.0 took 0.35 s and 7.7 s). Patterns are short. A host that lets untrusted code CALL the
  builder charges each call the number of steps in the chain it extends.
- **The size of what it is given.** Reading is linear, not free. The largest patterns the
  limits allow take up to half a second to read on Node and up to a second and a half on Bun
  (a row of 1,700,000 column names; a million one-range classes take one second), and up to
  0.2 s more on first use. The pattern then keeps up to 420 MB on Node and 580 MB on Bun (a
  million classes; 40 to 200 MB for most shapes), and one that has failed keeps a message for
  each node that failed, up to as much again. A host that takes patterns as JSON text caps the
  text.
- **How much the writers write.** `describe()`, `toCode()` and JSON are linear in their output,
  and the output can be six times the text limit when every character needs an escape:
  96 million characters for sixteen million control characters, which take 0.3 s to write and
  0.4 s to read through, with up to 0.8 GB in use. A host that describes or saves patterns it
  did not write caps their size first.
- **What `fromRegex` holds while it works** is linear in the regex, and the constant is large:
  up to about 4 KB for each character, so the longest regex allowed can need half a gigabyte
  (99,000 `$` under the `m` flag: 0.4 to 0.5 GB at peak on Node, 0.7 on Bun). A host with less
  than that to spare takes shorter regexes.
- **One builder call with a long argument.** `charIn` and its kin read a range string of up to
  100,000 characters (about 270 bytes a character while it is read); `text` takes a literal up
  to the text limit by reference. A host that lets untrusted code call the builder charges a
  call for the length of what it is given.
- **How many steps a translated regex takes.** A row of n lazy quantifiers becomes a pattern
  that tries 2^n ways (17 of them before twenty characters: three to eight million steps on a short
  input the regex matches at once). The budget stops it, as it did in 0.1.0; it is a property
  of the translation, and `.until(x)` written directly does not have it.
- **The rest of the input after `replaceFirst`'s match** is copied into the result uncounted, at
  the speed memory copies.

## Reviews live in `reviews/`, not `docs/`

`docs/` is the doc site's build output, regenerated and served publicly.
