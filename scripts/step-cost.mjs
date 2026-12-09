/**
 * What a step costs, and what reading a pattern costs, on hostile shapes.
 *
 * The step budget bounds a call only if (1) no pattern can make one counted step expensive and
 * (2) the work done before the first step (reading and checking the pattern) is linear. Tests
 * hold both by COUNTING work; this script is the measurement behind the numbers in DECISIONS.md.
 * It is a lane, not a test: timings on a shared machine are noisy, so it prints a table and
 * fails only past a generous ceiling.
 *
 *   bun scripts/step-cost.mjs            # Bun, against src/
 *   bun scripts/step-cost.mjs --node     # and Node, against dist/ (run `bun run build:lib` first)
 *
 * Plain JavaScript so that Node can run the same file. Each shape is one a review found
 * unbounded in 0.1.0 or in a first fix of it.
 */
import { join, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

/** A step may cost this many times a plain one before the lane fails. */
const CEILING = 40
/** Reading the last patterns of a long run may take this many times what the first ones took. */
const CHURN = 4
/** Node's heap limit, in MB, for the regexes that made the translator hold the most. */
const SMALL_HEAP = 64

/**
 * What made the library HOLD a great deal at once, so that a process with a small heap was
 * killed with no error to catch. `fromRegex` kept a copy of a large set for every position of a
 * sequence (160 to 310 MB); the first use of a pattern kept a set of capture names on every
 * level (144 MB for the shape below, gigabytes for larger ones); `toCode()` kept a list entry
 * and a small string for every character it escaped (340 MB for four million). Each runs in a
 * Node of its own with a small heap; the lane fails if one does not finish.
 */
const apartFrom = (n, offset = 0) => Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + (i + offset) * 2))
const HELD = {
  '1,900 lookaheads before a class of 2,000 characters': (lib) => lib.fromRegex('(?=.)'.repeat(1_900) + `[${apartFrom(2_000).join('')}]`),
  '80 lookaheads before a class of 48,000 characters': (lib) => lib.fromRegex('(?=.)'.repeat(80) + `[${apartFrom(48_000).join('')}]`),
  '2,000 optional items whose first characters all differ': (lib) => lib.fromRegex(apartFrom(2_000).map((c) => c + '?').join('') + 'x'),
  '100 optional items before 20,000 options': (lib) => lib.fromRegex(apartFrom(100, 30_000).map((c) => c + '?').join('') + `(?:${apartFrom(20_000).join('|')})x`),
  '1,400 lookaheads that each take one character from a class of 2,500': (lib) => lib.fromRegex(apartFrom(1_400).map((c) => `(?=[^${c}])`).join('') + `[${apartFrom(2_500).join('')}]`),
  '900 optional items, each before a lookahead that narrows a class of 1,500': (lib) => lib.fromRegex(apartFrom(900).map((c, i) => `${c}?(?=[^${apartFrom(1, i + 5_000)[0]}])`).join('') + `[${apartFrom(1_500, 5_000).join('')}]`),
  '49,990 options in order': (lib) => lib.fromRegex(`(?:${Array.from({ length: 49_990 }, (_, i) => String.fromCharCode(0x4e00 + (i % 20_000))).join('|')})`),
  '20,000 captures under 190 sequences, read and used once': (lib) => {
    let node = { kind: 'sequence', items: Array.from({ length: 20_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }
    for (let i = 0; i < 190; i++) node = { kind: 'sequence', items: [node, { kind: 'anyChar' }] }
    lib.fromJSON(node).find('x', { maxSteps: 10 })
  },
  'toCode of a literal of 4,000,000 apostrophes': (lib) => lib.pattern.text("'".repeat(4_000_000)).toCode().length,
  'toCode of a class with a 4,000,000-character label that looks like a range string': (lib) => lib.fromJSON({ kind: 'chars', ranges: [[97, 98]], label: 'one of ' + 'ab'.repeat(2_000_000) }).toCode().length,
  '20,000 captures under 190 captures, read and used once': (lib) => {
    let node = { kind: 'sequence', items: Array.from({ length: 20_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }
    for (let i = 0; i < 190; i++) node = { kind: 'capture', name: 'w' + i, item: node }
    lib.fromJSON(node).find('x', { maxSteps: 10 })
  },
}
/** Reading and first-use checking a pattern may take this long before the lane fails. */
const ADMISSION_MS = 2_000

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const onBun = typeof globalThis.Bun !== 'undefined'

async function measure(entry) {
  const { pattern, fromJSON, fromRegex, LIMITS } = await import(entry)
  const lit = (text) => ({ kind: 'literal', text })
  const run = (name, f) => {
    const meter = { steps: 0 }
    const t = performance.now()
    try {
      f(meter)
    } catch (e) {
      if (e.name !== 'PatternBudgetError') throw e
    }
    return { name, steps: meter.steps, ms: performance.now() - t }
  }
  /** `n` characters two code points apart, so no two of them join into a range. */
  const apart = (n, offset = 0) => Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + i * 2 + offset))
  /** A shape whose pattern and text take time to make: made first, so only the run is timed. */
  const prepared = (name, prepare) => run(name, prepare())
  const D = LIMITS.delimiter
  const big = { maxSteps: 1e9 }
  const manyRanges = () => fromJSON({ kind: 'repeat', min: 0, max: null, item: { kind: 'chars', ranges: Array.from({ length: 200_000 }, (_, i) => [i * 3, i * 3]) } })
  const perStep = [
    run('baseline: digits over 2M digits', (meter) => pattern.digits().parse('1'.repeat(2_000_000), { ...big, meter })),
    run(`balanced, ${D}-unit close that nearly matches everywhere`, (meter) =>
      fromJSON({ kind: 'balanced', open: '(', close: 'a'.repeat(D - 1) + ')', quotes: '"\'`~^|!?', escape: '\\' }).parse('(' + 'a'.repeat(1_000_000), { ...big, meter })
    ),
    run(`quoted, ${D}-unit quote and escape`, (meter) =>
      fromJSON({ kind: 'quoted', quote: 'a'.repeat(D - 1) + '"', escape: 'a'.repeat(D - 1) + '\\' }).parse('a'.repeat(D - 1) + '"' + 'a'.repeat(1_000_000), { ...big, meter })
    ),
    run('fixed-width row of 20,000 columns, short lines', (meter) => {
      const names = Array.from({ length: 20_000 }, (_, i) => 'c' + i)
      const row = { kind: 'columns', names, widths: names.map(() => 1), separator: null }
      fromJSON({ kind: 'separatedBy', item: row, separator: lit('\n'), min: 0, trailing: true }).parse('x\n'.repeat(50), { ...big, meter })
    }),
    run('look-behind of a 1M-character literal, failing everywhere', (meter) =>
      fromJSON({ kind: 'sequence', items: [{ kind: 'precededBy', item: lit('z'.repeat(1_000_000)) }, lit('q')] }).findAll('a'.repeat(200_000), { ...big, meter })
    ),
    run('two long labels failing at one position', (meter) => {
      const not = (n) => pattern.ifNotFollowedBy(pattern.charNotIn('q'.repeat(99_999) + n)) // the longest range string, so the longest label
      pattern.zeroOrMore(pattern.oneOf(not(1), not(2), pattern.anyChar())).parse('a'.repeat(200_000), { ...big, meter })
    }),
    run('a missing separator described by 50,000 options', (meter) =>
      pattern.columns(['a', 'b'], { separatedBy: pattern.text('|').oneOf(...Array.from({ length: 50_000 }, (_, i) => 'k' + i)) }).findAll('x\n'.repeat(100_000), { ...big, meter })
    ),
    run('190 captures nested over 2,000 captures', (meter) => {
      let node = { kind: 'sequence', items: Array.from({ length: 2_000 }, (_, i) => ({ kind: 'capture', name: 'k' + i, item: { kind: 'start' } })) }
      for (let i = 0; i < 190; i++) node = { kind: 'capture', name: 'd' + i, item: node }
      const p = fromJSON(node)
      for (let i = 0; i < 200; i++) p.find('', { ...big, meter })
    }),
    run('replaceAll: a 1,000-character template, 20,000 matches', (meter) => fromJSON({ kind: 'lineStart' }).replaceAll('\n'.repeat(20_000), 'y'.repeat(1_000), { ...big, meter })),
    run('number: digits, then a search for numbers', (meter) => pattern.number().findAll('12345.678e9 '.repeat(100_000), { ...big, meter })),
    prepared('chars with 200,000 ranges', () => {
      const p = manyRanges()
      const text = '\u0000'.repeat(1_000_000)
      return (meter) => p.parse(text, { ...big, meter })
    }),
    prepared('chars with 200,000 ranges, text all over them', () => {
      const p = manyRanges()
      const text = Array.from({ length: 1_000_000 }, (_, i) => String.fromCodePoint(((i * 7919) % 200_000) * 3)).join('')
      return (meter) => p.parse(text, { ...big, meter })
    }),
    run(`balanced, ${D}-unit open and close that both nearly match`, (meter) =>
      fromJSON({ kind: 'balanced', open: 'a'.repeat(D - 1) + '(', close: 'a'.repeat(D - 1) + ')', quotes: '"\'`~^|!?', escape: '\\' }).parse('a'.repeat(D - 1) + '(' + 'a'.repeat(1_000_000), { ...big, meter })
    ),
    prepared(`a parse that fails after ${2 * D} line breaks a step`, () => {
      const p = fromJSON({ kind: 'quoted', quote: '\n'.repeat(D), escape: 'double' })
      const text = '\n'.repeat(D) + '\n'.repeat(2 * D * 5_000)
      return (meter) => {
        for (let i = 0; i < 20; i++) p.parse(text, { ...big, meter })
      }
    }),
    prepared('a parse that keeps 480,000 captures', () => {
      const p = fromJSON({ kind: 'sequence', items: Array.from({ length: 480_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) })
      const text = 'x'.repeat(480_000)
      p.parse(text, big) // the first use, with its checks, is not what is timed
      return (meter) => p.parse(text, { ...big, meter })
    }),
    run('a row separator that reuses one piece 16 levels deep, missing in every row', (meter) => {
      let q = pattern.text('a')
      for (let i = 0; i < 16; i++) q = pattern.oneOf(q, q)
      pattern.columns(['a', 'b'], { separatedBy: pattern.text(',').group(q) }).findAll('x\n'.repeat(100_000), { ...big, meter })
    }),
  ]
  const nest = (inner, n, wrap) => {
    for (let i = 0; i < n; i++) inner = wrap(inner)
    return inner
  }
  const tiny = { maxSteps: 100 }
  const admission = [
    run('fromJSON: a look-behind over 150 nested choices', () => fromJSON({ kind: 'precededBy', item: nest({ kind: 'anyChar' }, 150, (x) => ({ kind: 'oneOf', options: [x, { kind: 'anyChar' }] })) })),
    run('builder: p = oneOf(p, p), 18 times, then first use', (meter) => {
      let p = pattern.text('a')
      for (let i = 0; i < 18; i++) p = pattern.oneOf(p, p)
      p.parse('b', { ...tiny, meter })
    }),
    run('fromJSON: the same sharing in an object, then first use', (meter) => fromJSON(nest(lit('a'), 18, (x) => ({ kind: 'oneOf', options: [x, x] }))).find('b', { ...tiny, meter })),
    run('refusing p = oneOf(p, p) 150 levels deep (it is too large written out)', () => {
      try {
        fromJSON(nest(lit('a'), 150, (x) => ({ kind: 'oneOf', options: [x, x] })))
      } catch (e) {
        if (e.name !== 'PatternError') throw e
      }
    }),
    run('fromJSON: 200,000 captures in a sequence, then first use', (meter) =>
      fromJSON({ kind: 'sequence', items: Array.from({ length: 200_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }).find('x', { ...tiny, meter })
    ),
    run('fromJSON: a choice of 900,000 options, then first use', (meter) => fromJSON({ kind: 'oneOf', options: Array.from({ length: 900_000 }, (_, i) => lit('k' + i)) }).find('x', { ...tiny, meter })),
    // First use kept a set of names on every level: 6 s and 2.9 GB for the first of these.
    run('fromJSON: 450,000 captures under 195 sequences, then first use', (meter) => {
      let node = { kind: 'sequence', items: Array.from({ length: 450_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }
      for (let i = 0; i < 195; i++) node = { kind: 'sequence', items: [node, { kind: 'anyChar' }] }
      fromJSON(node).find('x', { ...tiny, meter })
    }),
    run('fromJSON: 370,000 captures under 195 captures, then first use', (meter) => {
      let node = { kind: 'sequence', items: Array.from({ length: 370_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }
      for (let i = 0; i < 195; i++) node = { kind: 'capture', name: 'w' + i, item: node }
      fromJSON(node).find('x', { ...tiny, meter })
    }),
    // The most text a pattern may hold, written out each way (a piece used sixteen times).
    run('describe, toCode and JSON of sixteen uses of a 1,000,000-character literal', () => {
      const million = pattern.text('x'.repeat(1_000_000))
      const p = pattern.oneOf(...Array.from({ length: 16 }, () => million))
      return p.describe().length + p.toCode().length + JSON.stringify(p).length
    }),
    run('toCode of a 16,000,000-character literal that needs escaping throughout', () => pattern.text("'\\\n".repeat(4_000_000)).toCode().length),
    // Built a level at a time with `join`, the text was copied once a level: 2.9 s for this.
    run('toCode and describe of 16,000,000 control characters 198 levels down, read through', () => {
      let node = { kind: 'literal', text: '\u0001'.repeat(16_000_000) }
      for (let i = 0; i < 198; i++) node = { kind: 'sequence', items: [node, { kind: 'anyChar' }] }
      const p = fromJSON(node)
      let sum = 0
      for (const text of [p.toCode(), p.describe()]) for (let i = 0; i < text.length; i += 4096) sum += text.charCodeAt(i)
      return sum
    }),
    // A buffer made for every string that needed an escape: 4.7 s on Bun for this.
    run('toCode of 999,990 quoted pieces whose quote and escape each need an escape', () => {
      const node = { kind: 'sequence', items: Array.from({ length: 999_990 }, () => ({ kind: 'quoted', quote: "'", escape: '\\' })) }
      return fromJSON(node).toCode().length
    }),
    // toCode read a class's label as a range string, whatever its length: 1.7 s and 3 GB.
    run('toCode of a class with a 15,900,000-character label that looks like a range string', () => fromJSON({ kind: 'chars', ranges: [[97, 98]], label: 'one of ' + 'ab'.repeat(7_950_000) }).toCode().length),
    // toCode wrote the whole inside of every label as JSON, three times: over half a minute.
    run('toCode of 199 labels around 900,000 nodes', () => {
      let node = { kind: 'sequence', items: Array.from({ length: 900_000 }, () => ({ kind: 'anyChar' })) }
      for (let i = 0; i < 199; i++) node = { kind: 'describedAs', label: 'level ' + i, item: node }
      return fromJSON(node).toCode().length
    }),
    run('describe, toCode and JSON of a pattern 524,287 nodes written out', () => {
      let p = pattern.text('a')
      for (let i = 0; i < 18; i++) p = pattern.oneOf(p, p)
      return p.describe().length + p.toCode().length + JSON.stringify(p).length
    }),
    run('fromRegex: 60 nested look-behinds of unequal options', () => {
      let inner = 'a'
      for (let i = 0; i < 60; i++) inner = `(?<=${inner}|bb)a`
      fromRegex(`(?<=${inner}|bb)x`)
    }),
    run('fromRegex: \\k five thousand times', () => fromRegex('\\k'.repeat(5_000))),
    run('fromRegex: 20,000 options with more after them', () => fromRegex(`(?:${Array.from({ length: 20_000 }, (_, i) => String.fromCodePoint(0x4e00 + i) + 'x').join('|')})z`)),
    // The sweep for options that collide kept a sorted list and inserted into the middle of it:
    // a second on a cold Node for this many options (it needs something after them to run).
    run('fromRegex: 49,990 one-character options in order, with more after them', () => fromRegex(`(?:${Array.from({ length: 49_990 }, (_, i) => String.fromCharCode(0x3000 + i)).join('|')})x`)),
    run('fromRegex: 49,990 one-character options in no order, with more after them', () => fromRegex(`(?:${Array.from({ length: 49_990 }, (_, i) => String.fromCharCode(0x3000 + ((i * 7919) % 49_990))).join('|')})x`)),
    run('fromRegex: one 196,608-character set, 476 times, under iu', () => fromRegex('[\\u{20000}-\\u{4FFFF}]'.repeat(476), 'iu')),
    // Options whose first characters do not merge into one range: each of these was 4 to 13 s.
    run('fromRegex: 20,000 one-character options that do not merge, then more', () => fromRegex(`(?:${apart(20_000).join('|')})x`)),
    run('fromRegex: 40,000 one-character options, shuffled, then more', () => fromRegex(`(?:${apart(40_000).map((c, i, all) => all[(i * 7919) % all.length]).join('|')})x`)),
    run('fromRegex: 20,000 options, the last empty, before a class of 10,500 characters', () => fromRegex(`(?:${apart(20_000).join('|')}|)[${apart(10_500, 1).join('')}]`)),
    // Rows of lazy quantifiers: 25 s and 3 GB to refuse, and one ran Node out of memory.
    ...[
      ['1,250 of one kind', 'a*?'.repeat(1_250) + '!'],
      ['1,150 of ten kinds', 'a+?b+?c+?d+?e+?f+?g+?h+?i+?j+?'.repeat(115) + '!'],
      ['30,000', 'x+?'.repeat(30_000) + '!'],
      ['300 that capture', '(a*?)'.repeat(300) + '!'],
    ].map(([name, source]) =>
      run(`fromRegex: refusing a row of lazy quantifiers, ${name}`, () => {
        try {
          fromRegex(source)
          throw new Error('this regex was expected to be refused')
        } catch (e) {
          if (e.code !== 'too-large') throw e
        }
      })
    ),
    // Still quadratic, and stopped by the translator's count of its own work.
    run('fromRegex: refusing 10,000 optional characters in a row', () => {
      try {
        fromRegex(`${apart(10_000).map((c) => c + '?').join('')}x`)
        throw new Error('this regex was expected to be refused')
      } catch (e) {
        if (e.code !== 'too-large') throw e
      }
    }),
  ]
  // Many patterns read and used one after another: the last must cost what the first did. With
  // tables keyed by node this climbed fifty-fold on Node, for every later pattern in the process.
  const sample = JSON.stringify({ kind: 'sequence', items: Array.from({ length: 50_000 }, (_, i) => (i % 2 ? { kind: 'anyChar' } : lit('k' + i))) })
  const each = []
  for (let i = 0; i < 200; i++) {
    const t = performance.now()
    try {
      fromJSON(JSON.parse(sample)).find('x', tiny)
    } catch (e) {
      if (e.name !== 'PatternBudgetError') throw e
    }
    each.push(performance.now() - t)
  }
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
  const churn = { first: mean(each.slice(0, 20)), last: mean(each.slice(-20)), worst: Math.max(...each) }
  return { engine: onBun ? `Bun ${globalThis.Bun.version}` : `Node ${process.version}`, perStep, admission, churn }
}

function report(r) {
  const nsPerStep = (row) => (row.ms * 1e6) / Math.max(1, row.steps)
  const base = nsPerStep(r.perStep[0])
  let ok = true
  console.log(`\n${r.engine}: time per step (a plain step is ${base.toFixed(0)} ns)`)
  for (const row of r.perStep) {
    const ratio = nsPerStep(row) / base
    if (ratio > CEILING) ok = false
    console.log(`  ${row.name.padEnd(74)} ${String(row.steps).padStart(10)} steps ${nsPerStep(row).toFixed(0).padStart(6)} ns ${ratio.toFixed(1).padStart(6)}x${ratio > CEILING ? '  OVER' : ''}`)
  }
  console.log(`${r.engine}: reading and first use, before any budget applies`)
  for (const row of r.admission) {
    if (row.ms > ADMISSION_MS) ok = false
    console.log(`  ${row.name.padEnd(74)} ${row.ms.toFixed(0).padStart(6)} ms${row.ms > ADMISSION_MS ? '  OVER' : ''}`)
  }
  const slower = r.churn.last / r.churn.first
  if (slower > CHURN) ok = false
  console.log(`${r.engine}: 200 patterns of 50,000 nodes, read and used one after another`)
  console.log(`  first twenty ${r.churn.first.toFixed(0)} ms each, last twenty ${r.churn.last.toFixed(0)} ms each (${slower.toFixed(1)}x), slowest ${r.churn.worst.toFixed(0)} ms${slower > CHURN ? '  OVER' : ''}`)
  return ok
}

if (process.argv.includes('--held')) {
  // one regex, in a Node with a small heap, started by the run below
  const lib = await import(join(root, 'dist', 'index.js'))
  const t = performance.now()
  let outcome = 'done'
  try {
    HELD[process.argv[process.argv.indexOf('--held') + 1]](lib)
  } catch (e) {
    if (typeof e.code !== 'string' && e.name !== 'PatternBudgetError') throw e
    outcome = e.code ? `refused (${e.code})` : 'done (out of steps)'
  }
  console.log(JSON.stringify({ outcome, ms: performance.now() - t, heap: process.memoryUsage().heapUsed / 1e6 }))
} else if (process.argv.includes('--json')) {
  // the Node half, started by the run below: measure against dist/ and hand the rows back
  console.log(JSON.stringify(await measure(join(root, 'dist', 'index.js'))))
} else {
  let ok = report(await measure(join(root, onBun ? 'src/index.ts' : 'dist/index.js')))
  if (onBun && process.argv.includes('--node')) {
    if (!existsSync(join(root, 'dist', 'index.js'))) {
      console.error('no dist/index.js: run `bun run build:lib` first')
      process.exit(2)
    }
    const node = spawnSync('node', [fileURLToPath(import.meta.url), '--json'], { encoding: 'utf8', maxBuffer: 1 << 24 })
    if (node.status !== 0) {
      console.error(node.stderr)
      process.exit(2)
    }
    ok = report(JSON.parse(node.stdout.trim().split('\n').pop())) && ok
    console.log(`Node, each in a process with a ${SMALL_HEAP} MB heap: what the library holds at once`)
    for (const name of Object.keys(HELD)) {
      const held = spawnSync('node', [`--max-old-space-size=${SMALL_HEAP}`, fileURLToPath(import.meta.url), '--held', name], { encoding: 'utf8', maxBuffer: 1 << 24 })
      if (held.status !== 0) {
        ok = false
        console.log(`  ${name.padEnd(74)} DID NOT FINISH: ${/FATAL ERROR[^\n]*/.exec(held.stderr + held.stdout)?.[0] ?? `exit ${held.status}`}`)
        continue
      }
      const row = JSON.parse(held.stdout.trim().split('\n').pop())
      console.log(`  ${name.padEnd(74)} ${row.ms.toFixed(0).padStart(6)} ms  ${row.heap.toFixed(0).padStart(4)} MB in use after  ${row.outcome}`)
    }
  }
  process.exit(ok ? 0 : 1)
}
