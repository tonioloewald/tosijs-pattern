# fromRegex after look-behind (2026-12-05)

What `ifPrecededBy` / `ifNotPrecededBy` / `wordBoundary()` recovered, measured as the 2026-11-03
report was (`reports/from-regex-2026-11-03.md` has the method): every distinct regex literal
translated or refused, every translation run against its regex on generated inputs, `find`
and `findAll` both. BEFORE is the code at `b6bd502` (0.1.0 plus maintenance), AFTER is this
change, over the SAME corpora: tjs-lang's `src` at `d38ce832` and tjs-lang's `node_modules`.

| Corpus | Regexes | Translated before | Translated after | Disagree |
| --- | ---: | ---: | ---: | ---: |
| tjs-lang `src` | 1,232 | 864 (70.1%) | 1,032 (83.8%) | 0 |
| tjs-lang `node_modules` | 5,383 | 2,869 (53.3%) | 3,461 (64.3%) | 0 |

Refusals for looking behind (`word-boundary`, `multiline-start`, `lookbehind`): 214 → 3 in `src`,
1,419 → 1 in `node_modules`. What is left is lookbehind of varying length
(`(?<=^[ \t]*)`), refused on purpose: looking back an unknown distance is a scan.

Not every regex freed from the look-behind refusal translates: in `src` 168 of 211 do, in
`node_modules` 592 of 1,418. The rest meet a refusal the look-behind one had hidden, mostly
backtracking: `alternation-backtracks` went 456 → 928. Some are right to refuse; others only
because the check is local: `(?!(?:instanceof|in|of)\b)` is refused because two options start
with `i`, though the longer is already first and `\b` settles it. Proving such orderings safe is
the next lever (CLAUDE.md, work item 1c).

The translator's new rule (`\w+\b`: a one-set repetition before a boundary) was mutation-checked:
dropping its at-least-one condition, or ignoring `\B` vs `\b`, each turns a test red.

Reproduce: `bun scripts/from-regex-report.ts <dir>`.

## AFTER, corpus 1: tjs-lang `src`

559 files, 1232 distinct regex literals

| Outcome | Regexes | Share |
| --- | ---: | ---: |
| translated, agrees on every generated input | 1032 | 83.8% |
| translated, DISAGREES (a translator bug) | 0 | 0.0% |
| refused | 200 | 16.2% |

## Refusals, ranked

| Reason | Regexes | Share of all | Examples |
| --- | ---: | ---: | --- |
| `repetition-backtracks` | 150 | 12.2% | `/Invalid run option quotaUsed.*(extensibl/` `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` `/^\/# Title[^]*#\/$/` |
| `alternation-backtracks` | 29 | 2.4% | `/\bunsafe[ \t]+(?!(?:instanceof\|in\|of)\b)/g` `/(?:^\|[;\n}])import\s*(?:[^"';]*?from)?\s/g` `/ˋˋˋ(typescript\|tjs\|js\|javascript)(?::[a-/g` |
| `backreference` | 9 | 0.7% | `/\(([^\|)]+)\\|\1\)[+*]/` `/^(['"ˋ]).*\1$/` `/^(\s*)import\s*\{([^}]*?)\}\s*from\s*(['/gm` |
| `lazy` | 4 | 0.3% | `/test\.__tjs\s*=\s*(\{[\s\S]*?\});?\s*$/` `/\/\*\s*@tjs\s+predicate(\([^)]*\)\s*\{[\/g` `/\/\*\s*@tjs\s+declaration\s*(\{[\s\S]*?\/g` |
| `lookbehind` | 3 | 0.2% | `/(?<=^[ \t]*)\/\*#([\s\S]*?)\*\//gm` `/(?<=^[ \t]*)\/\*\*([\s\S]*?)\*\//gm` `/(?<=^[ \t]*)\/\*#[\s\S]*?\*\//gm` |
| `capture-in-repetition` | 2 | 0.2% | `/^[a-z]+(-[a-z]+)*$/` `/^(a+)+$/` |
| `unicode-property` | 2 | 0.2% | `/[$#\\\p{ID_Continue}]/u` `/[$\p{ID_Continue}]/u` |
| `unsupported-flag` | 1 | 0.1% | `/(true\|false\|null\|undefined)\b/y` |

## AFTER, corpus 2: tjs-lang `node_modules`

4484 files, 5383 distinct regex literals

| Outcome | Regexes | Share |
| --- | ---: | ---: |
| translated, agrees on every generated input | 3461 | 64.3% |
| translated, DISAGREES (a translator bug) | 0 | 0.0% |
| refused | 1922 | 35.7% |

## Refusals, ranked

| Reason | Regexes | Share of all | Examples |
| --- | ---: | ---: | --- |
| `alternation-backtracks` | 928 | 17.2% | `/^(animation-iteration-count\|column-count/` `/(?:^\|\s)lang(?:uage)?-([\w-]+)(?=\s\|$)/i` `/(?:"(?:\\(?:\r\n\|[\s\S])\|[^"\\\r\n])*"\|'/` |
| `repetition-backtracks` | 670 | 12.4% | `/^[a-zA-Z0-9\-_]+?\.[a-zA-Z0-9\-_]+?\.([a/` `/^([-\w]*?)((_)?(\d+)(\w?))?$/` `/^([^\]]+)(\[.+)/` |
| `backreference` | 184 | 3.4% | `/(^=\s*(["']\|(?!["'])))\S[\s\S]*(?=\2$)/` `/(["'])(?:\\(?:\r\n\|[\s\S])\|(?!\1)[^\\\r\/` `/((?:^\|[,{])[ \t]*)(["'])(?:\\(?:\r\n\|[\s/m` |
| `caseless-non-ascii` | 46 | 0.9% | `/<!\[CDATA\[[\s\S]*?\]\]>/i` `/(^<!\[CDATA\[)[\s\S]+?(?=\]\]>$)/i` `/(^\|[^-\w\xA0-\uFFFF])(?!\s)[-_a-z\xA0-\u/i` |
| `lazy` | 39 | 0.7% | `/<!--(?:(?!<!--)[\s\S])*?-->/` `/(<__[^>]*>)(?:<!\[CDATA\[(?:[^\]]\|\](?!\/` `/@[\w-](?:\((?:[^(){}]\|\([^(){}]*\))*\)\|[/` |
| `capture-in-repetition` | 17 | 0.3% | `/\w+(-\w+)+/` `/^\.?([^.[\](),])+(\.[^.[\](),]+\|\[\d+\]\|/` `/^([^\x00-\x20\x22\x28\x29\x2c\x2e\x3a-\x/` |
| `unicode-property` | 13 | 0.2% | `/^[\p{Ll}\p{Lo}][\p{Ll}\p{Lo}\p{N}_-]{0,6/u` `/^[\p{Ll}\p{Lo}\p{N}_-]{0,63}$/u` `/^[\p{ID_Start}_$][\p{ID_Continue}$\u200c/u` |
| `capture-in-lookahead` | 12 | 0.2% | `/^(?!\#([a-z0-9]+))[\#\{\}]/gi` `/^(?:[^\x00]*?(?=(\{\{)))/` `/^(?:[^\x00]+?(?=(\{\{\{\{)))/` |
| `unsupported-flag` | 8 | 0.1% | `/(?:[^\S\n\r\u2028\u2029]\|\/\/.*\|\/\*.*?\/y` `/in(?:stanceof)?/y` `/(?:[^\\]\|(?<previousEscape>\\.))*?(?<dec/suy` |
| `empty-repetition` | 4 | 0.1% | `/(?:\b0x[\da-f]+\b\|(?:\b\d+(?:\.\d*)?\|\B\/i` `/\. *\.\|[*\/!](?: *=)?\|%(?: *=\|(?: *#)?(?/` `/^(?:[ \t]*(?:\n\|$))+/` |
| `lookbehind` | 1 | 0.0% | `/(?<=^\\+).$/su` |

## BEFORE, for comparison: refusals ranked

### `src`


| Reason | Regexes | Share of all | Examples |
| --- | ---: | ---: | --- |
| `repetition-backtracks` | 121 | 9.8% | `/Invalid run option quotaUsed.*(extensibl/` `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` `/^\/# Title[^]*#\/$/` |
| `word-boundary` | 118 | 9.6% | `/\bRuntimeContext\b/` `/\bunsafe[ \t]+(?!(?:instanceof\|in\|of)\b)/g` `/\bfunction\b[\s\S]*\)\s*$/` |
| `multiline-start` | 77 | 6.3% | `/^ˋˋˋjs\n([\s\S]*?)^ˋˋˋ$/gm` `/^import .*$/gm` `/^ˋˋˋjs\n([\s\S]*?)^ˋˋˋ$/m` |
| `alternation-backtracks` | 19 | 1.5% | `/(?:^\|[;\n}])import\s*(?:[^"';]*?from)?\s/g` `/ˋˋˋ(typescript\|tjs\|js\|javascript)(?::[a-/g` `/(^\|\s)\S*tjs-playground(\s\|$)/` |
| `lookbehind` | 19 | 1.5% | `/(?<![\w-])-{1,2}[a-zA-Z][\w-]*/g` `/(?<![.])\b([a-zA-Z_][a-zA-Z0-9_]*)\b/g` `/(?<![\w$])name = /` |
| `backreference` | 5 | 0.4% | `/\(([^\|)]+)\\|\1\)[+*]/` `/^(['"ˋ]).*\1$/` `/^(['"ˋ])([^]*?)\1\s*/d` |
| `lazy` | 4 | 0.3% | `/test\.__tjs\s*=\s*(\{[\s\S]*?\});?\s*$/` `/\/\*\s*@tjs\s+predicate(\([^)]*\)\s*\{[\/g` `/\/\*\s*@tjs\s+declaration\s*(\{[\s\S]*?\/g` |
| `capture-in-repetition` | 2 | 0.2% | `/^[a-z]+(-[a-z]+)*$/` `/^(a+)+$/` |
| `unicode-property` | 2 | 0.2% | `/[$#\\\p{ID_Continue}]/u` `/[$\p{ID_Continue}]/u` |
| `unsupported-flag` | 1 | 0.1% | `/(true\|false\|null\|undefined)\b/y` |

### `node_modules`


| Reason | Regexes | Share of all | Examples |
| --- | ---: | ---: | --- |
| `word-boundary` | 1172 | 21.8% | `/:host\b/g` `/(\bselector\s*\(\s*(?![\s)]))(?:[^()\s]\|/` `/!important\b/i` |
| `alternation-backtracks` | 456 | 8.5% | `/^(animation-iteration-count\|column-count/` `/(?:^\|\s)lang(?:uage)?-([\w-]+)(?=\s\|$)/i` `/(?:"(?:\\(?:\r\n\|[\s\S])\|[^"\\\r\n])*"\|'/` |
| `repetition-backtracks` | 375 | 7.0% | `/^[a-zA-Z0-9\-_]+?\.[a-zA-Z0-9\-_]+?\.([a/` `/^([-\w]*?)((_)?(\d+)(\w?))?$/` `/^([^\]]+)(\[.+)/` |
| `multiline-start` | 244 | 4.5% | `/((?:^\|[,{])[ \t]*)(["'])(?:\\(?:\r\n\|[\s/m` `/((?:^\|[,{])[ \t]*)(?!\s)[_$a-zA-Z\xA0-\u/m` `/^.+/m` |
| `backreference` | 146 | 2.7% | `/(^=\s*(["']\|(?!["'])))\S[\s\S]*(?=\2$)/` `/(["'])(?:\\(?:\r\n\|[\s\S])\|(?!\1)[^\\\r\/` `/(~~?)(?:(?!~)<inner>)+\2/` |
| `lazy` | 34 | 0.6% | `/<!--(?:(?!<!--)[\s\S])*?-->/` `/(<__[^>]*>)(?:<!\[CDATA\[(?:[^\]]\|\](?!\/` `/@[\w-](?:\((?:[^(){}]\|\([^(){}]*\))*\)\|[/` |
| `caseless-non-ascii` | 31 | 0.6% | `/<!\[CDATA\[[\s\S]*?\]\]>/i` `/(^<!\[CDATA\[)[\s\S]+?(?=\]\]>$)/i` `/(^\|[^-\w\xA0-\uFFFF])(?!\s)[-_a-z\xA0-\u/i` |
| `capture-in-repetition` | 17 | 0.3% | `/\w+(-\w+)+/` `/^\.?([^.[\](),])+(\.[^.[\](),]+\|\[\d+\]\|/` `/^([^\x00-\x20\x22\x28\x29\x2c\x2e\x3a-\x/` |
| `unicode-property` | 13 | 0.2% | `/^[\p{Ll}\p{Lo}][\p{Ll}\p{Lo}\p{N}_-]{0,6/u` `/^[\p{Ll}\p{Lo}\p{N}_-]{0,63}$/u` `/^[\p{ID_Start}_$][\p{ID_Continue}$\u200c/u` |
| `capture-in-lookahead` | 12 | 0.2% | `/^(?!\#([a-z0-9]+))[\#\{\}]/gi` `/^(?:[^\x00]*?(?=(\{\{)))/` `/^(?:[^\x00]+?(?=(\{\{\{\{)))/` |
| `unsupported-flag` | 8 | 0.1% | `/(?:[^\S\n\r\u2028\u2029]\|\/\/.*\|\/\*.*?\/y` `/in(?:stanceof)?/y` `/(?:[^\\]\|(?<previousEscape>\\.))*?(?<dec/suy` |
| `lookbehind` | 3 | 0.1% | `/\r(?!\n)\|(?<!\r)\n/g` `/\s*\/\/.*$(?<!,)/u` `/(?<=^\\+).$/su` |
| `empty-repetition` | 3 | 0.1% | `/\. *\.\|[*\/!](?: *=)?\|%(?: *=\|(?: *#)?(?/` `/^(?:[ \t]*(?:\n\|$))+/` `/(^\|\\\/)?\\\*$/` |
