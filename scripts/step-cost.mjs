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
  const D = LIMITS.delimiter
  const big = { maxSteps: 1e9 }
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
      const not = (n) => pattern.ifNotFollowedBy(pattern.charNotIn('q'.repeat(100_000) + n))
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
    run('chars with 200,000 ranges', (meter) =>
      fromJSON({ kind: 'repeat', min: 0, max: null, item: { kind: 'chars', ranges: Array.from({ length: 200_000 }, (_, i) => [i * 3, i * 3]) } }).parse('\u0000'.repeat(1_000_000), { ...big, meter })
    ),
  ]
  const nest = (inner, n, wrap) => {
    for (let i = 0; i < n; i++) inner = wrap(inner)
    return inner
  }
  const tiny = { maxSteps: 100 }
  const admission = [
    run('fromJSON: a look-behind over 150 nested choices', () => fromJSON({ kind: 'precededBy', item: nest({ kind: 'anyChar' }, 150, (x) => ({ kind: 'oneOf', options: [x, { kind: 'anyChar' }] })) })),
    run('builder: p = oneOf(p, p), 150 times, then first use', (meter) => {
      let p = pattern.text('a')
      for (let i = 0; i < 150; i++) p = pattern.oneOf(p, p)
      p.parse('b', { ...tiny, meter })
    }),
    run('fromJSON: the same sharing in an object, then first use', (meter) => fromJSON(nest(lit('a'), 150, (x) => ({ kind: 'oneOf', options: [x, x] }))).find('b', { ...tiny, meter })),
    run('fromJSON: 200,000 captures in a sequence, then first use', (meter) =>
      fromJSON({ kind: 'sequence', items: Array.from({ length: 200_000 }, (_, i) => ({ kind: 'capture', name: 'c' + i, item: { kind: 'anyChar' } })) }).find('x', { ...tiny, meter })
    ),
    run('fromJSON: a choice of 1,000,000 options, then first use', (meter) => fromJSON({ kind: 'oneOf', options: Array.from({ length: 1_000_000 }, (_, i) => lit('k' + i)) }).find('x', { ...tiny, meter })),
    run('fromRegex: 60 nested look-behinds of unequal options', () => {
      let inner = 'a'
      for (let i = 0; i < 60; i++) inner = `(?<=${inner}|bb)a`
      fromRegex(`(?<=${inner}|bb)x`)
    }),
    run('fromRegex: \\k five thousand times', () => fromRegex('\\k'.repeat(5_000))),
  ]
  return { engine: onBun ? `Bun ${globalThis.Bun.version}` : `Node ${process.version}`, perStep, admission }
}

function report(r) {
  const nsPerStep = (row) => (row.ms * 1e6) / Math.max(1, row.steps)
  const base = nsPerStep(r.perStep[0])
  let ok = true
  console.log(`\n${r.engine}: time per step (a plain step is ${base.toFixed(0)} ns)`)
  for (const row of r.perStep) {
    const ratio = nsPerStep(row) / base
    if (ratio > CEILING) ok = false
    console.log(`  ${row.name.padEnd(58)} ${String(row.steps).padStart(10)} steps ${nsPerStep(row).toFixed(0).padStart(6)} ns ${ratio.toFixed(1).padStart(6)}x${ratio > CEILING ? '  OVER' : ''}`)
  }
  console.log(`${r.engine}: reading and first use, before any budget applies`)
  for (const row of r.admission) {
    if (row.ms > ADMISSION_MS) ok = false
    console.log(`  ${row.name.padEnd(58)} ${row.ms.toFixed(0).padStart(6)} ms${row.ms > ADMISSION_MS ? '  OVER' : ''}`)
  }
  return ok
}

if (process.argv.includes('--json')) {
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
  }
  process.exit(ok ? 0 : 1)
}
