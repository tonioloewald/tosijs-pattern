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
`fromJSON`, the first use of a hand-built node), with what to write instead. Inside a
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
engine's matching loop and nothing else; two reviews of the first fix found the rest. The rules,
each with the test or measurement that holds it:

1. **One door.** Every pattern is read by `admit` (`admit.ts`): `fromJSON` and `new Pattern(node)`
   both. It checks every field's type, the closed set of kinds and `LIMITS`, reads each value
   once, and builds the pattern's nodes itself from what it read. The builder and the regex
   translator make their own nodes, which are `adopt`ed (frozen and recorded, not re-read) and
   checked once more at first use. So no field of the wrong type reaches the engine. A limit is
   only ever something the builder enforces too, so whatever the builder makes reads back from
   its own JSON; a label has no limit, because it is only shown, and what is shown is cut.
   (`admission.test.ts`)
2. **Reading a pattern is linear, because no budget covers it.** An object used in several
   places is admitted once and a cycle is refused; every analysis of a node (`fixedWidth`,
   `capturing`, `heightOf`, the capture, skip, look-behind and limit checks) is worked out once
   per node; depth is at most 200 for every pattern, since the engine and each check recurse
   once a level. A refused pattern is refused the same way again without re-checking. Held by
   COUNTING the work (`counted` in `nodes.ts`) at a size where the old behaviour is thousands of
   times the bound but still finishes, so a regression fails a test instead of hanging the run.
3. **A step is a bounded amount of work.** What the engine tests at every position is short
   (`LIMITS`: a delimiter 64 units, 8 quote characters, a name 100); a scan charges each
   character as it reads it and a loop over what the pattern lists charges each item (a test
   reads the engine and fails on a loop with no charge; a comment saying a loop is "charged
   elsewhere" has been wrong once, so prefer the charge); a hit owns its captures, so they are
   added to in place and never copied per level. That last one changes no result and no step
   count, so no test can see it: `scripts/step-cost.mjs` is what holds it.
4. **A failed check builds nothing.** Its message is built once per node, bounded in length, and
   reused. (Counted in `limits.test.ts`.)
5. **What a call builds besides the match is steps too.** A replacement's output is charged a
   step a character.
6. **A front end is capped.** `fromRegex` runs before any pattern exists: it translates each
   part once, and reads at most 100,000 characters and 200 levels (a 100,000-character word list
   translates in about 50 ms).

`scripts/step-cost.mjs` measures the hostile shapes. On 2026-12-08, the worst step cost 10 times a
plain one (22 to 29 ns): a 64-unit quote and escape on Node 22, a character set of 200,000 ranges
on Bun 1.4. Reading and first use of a 1,000,000-option choice took 1.3 to 1.6 s, and of 200,000
captures 0.35 s; the exponential shapes took under 5 ms. Before: a 100,000-character delimiter
cost 100 µs a step on Node, and 2 KB of nested choices did not finish.

What is NOT covered, and is the caller's:
- **Memory a result holds.** A captured text is a slice of the input and keeps it alive, as a
  regex capture does; `findAll` keeps a record per match. A caller that must not hold the input
  copies what it keeps.
- **Building a pattern with the builder.** Each call copies the chain so far, so a chain of n
  steps costs n² to build. Patterns are short; a host that lets untrusted code CALL the builder
  must charge for it.
- **The size of what it is given.** Reading is linear, not free: a 60 MB pattern takes a second.

## Reviews live in `reviews/`, not `docs/`

`docs/` is the doc site's build output, regenerated and served publicly.
