/**
 * Differential test: the Lean model (`pattern-ref`) against the shipping engine (`src/engine.ts`).
 *
 * Generates patterns over the model's twelve node kinds and inputs over a small alphabet that
 * includes a surrogate pair and lone surrogates, runs each case on both, and compares the
 * outcome (hit, miss, budget), the end position, every capture's text, and the STEP COUNT.
 * Any difference is a defect in one of them.
 *
 *   bun formal/differential.ts [cases=20000] [seed=1]
 *
 * Build the model first: `cd formal && lake build`.
 */
import { join } from 'path'
import { existsSync } from 'fs'
import { fromJSON, PatternBudgetError } from '../src/index'
import { context, match } from '../src/engine'

const N = Number(process.argv[2] ?? 20_000)
const SEED = Number(process.argv[3] ?? 1)
const exe = join(import.meta.dir, '.lake', 'build', 'bin', 'pattern-ref')
if (!existsSync(exe)) {
  console.error(`no ${exe}: run \`lake build\` in formal/ first`)
  process.exit(2)
}

// mulberry32: the run is reproducible from its seed
let state = SEED >>> 0
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const int = (n: number) => Math.floor(rand() * n)
const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!

// 'a' 'b' 'c' '1' '2' ' ' 'x', the two halves of U+1F600, and each half alone
const UNITS = [97, 98, 99, 49, 50, 32, 120, 0xd83d, 0xde00] as const
const text = (min: number, max: number) => {
  let s = ''
  const n = min + int(max - min + 1)
  for (let i = 0; i < n; i++) s += rand() < 0.15 ? '\u{1F600}' : String.fromCharCode(pick(UNITS))
  return s
}
const RANGES = [
  [[97, 99]],
  [[48, 57]],
  [[97, 122], [48, 57]],
  [[32, 32]],
  [[0x1f600, 0x1f600]],
  [[0xd800, 0xdfff]],
  [[0, 0x10ffff]],
]
const NAMES = ['a', 'b', 'c']

type J = Record<string, unknown>
function gen(depth: number): J {
  const leaf = depth <= 0 || rand() < 0.3
  if (leaf) {
    const k = int(10)
    if (k < 4) return { kind: 'literal', text: text(1, 3) }
    if (k < 7) return { kind: 'chars', ranges: pick(RANGES), ...(rand() < 0.3 ? { negated: true } : {}) }
    if (k < 8) return { kind: 'anyChar' }
    if (k < 9) return { kind: 'start' }
    return { kind: 'end' }
  }
  const sub = () => gen(depth - 1)
  switch (int(8)) {
    case 0:
    case 1:
      return { kind: 'sequence', items: Array.from({ length: 1 + int(3) }, sub) }
    case 2:
      return { kind: 'oneOf', options: Array.from({ length: 2 + int(2) }, sub) }
    case 3:
    case 4: {
      const min = int(3)
      return { kind: 'repeat', item: sub(), min, max: rand() < 0.5 ? null : min + int(3) }
    }
    case 5:
      return { kind: pick(['followedBy', 'notFollowedBy']), item: sub() }
    case 6:
      return { kind: 'capture', name: pick(NAMES), item: sub() }
    default:
      return { kind: 'until', item: sub() }
  }
}

const units = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i))
/** The model reads text as code units (a JSON string cannot carry a lone surrogate faithfully). */
function forModel(node: J): J {
  const out: J = {}
  for (const [k, v] of Object.entries(node)) {
    if (k === 'text') out.units = units(v as string)
    else if (Array.isArray(v) && v.length && typeof v[0] === 'object' && !Array.isArray(v[0])) out[k] = v.map((x) => forModel(x as J))
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = forModel(v as J)
    else out[k] = v
  }
  return out
}

interface Result {
  outcome: string
  end?: number
  steps: number
  texts?: Record<string, string>
}

function shipping(node: J, input: string, pos: number, maxSteps: number): Result {
  const p = fromJSON(node)
  const ctx = context(input, maxSteps)
  try {
    const h = match(p.node, ctx, pos)
    if (!h) return { outcome: 'miss', steps: ctx.steps }
    return { outcome: 'hit', end: h.end, steps: ctx.steps, texts: { ...(h.texts ?? {}) } }
  } catch (e) {
    if (e instanceof PatternBudgetError) return { outcome: 'budget', steps: e.steps }
    throw e
  }
}

const cases: { node: J; input: string; pos: number; maxSteps: number }[] = []
for (let i = 0; i < N; i++) {
  const input = text(0, 12)
  cases.push({
    node: gen(1 + int(4)),
    input,
    pos: int(input.length + 1),
    maxSteps: rand() < 0.25 ? 1 + int(60) : 1_000_000,
  })
}

const proc = Bun.spawn([exe], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
for (const c of cases)
  proc.stdin.write(JSON.stringify({ pattern: forModel(c.node), input: units(c.input), pos: c.pos, maxSteps: c.maxSteps }) + '\n')
proc.stdin.end()
const lines = (await new Response(proc.stdout).text()).trim().split('\n')
await proc.exited

let differ = 0
const seen: Record<string, number> = {}
const shown: string[] = []
for (let i = 0; i < cases.length; i++) {
  const c = cases[i]!
  const ours = shipping(c.node, c.input, c.pos, c.maxSteps)
  const raw = JSON.parse(lines[i] ?? '{"outcome":"missing"}')
  const model: Result = { outcome: raw.outcome, steps: raw.steps }
  if (raw.outcome === 'hit') {
    model.end = raw.end
    model.texts = {}
    for (const [name, a, b] of raw.caps as [string, number, number][]) model.texts[name] = c.input.slice(a, b)
  }
  seen[ours.outcome] = (seen[ours.outcome] ?? 0) + 1
  const same =
    ours.outcome === model.outcome &&
    ours.steps === model.steps &&
    ours.end === model.end &&
    JSON.stringify(Object.entries(ours.texts ?? {}).sort()) === JSON.stringify(Object.entries(model.texts ?? {}).sort())
  if (!same) {
    differ++
    if (shown.length < 5)
      shown.push(
        `case ${i}: ${JSON.stringify(c.node)}\n  input ${JSON.stringify(units(c.input))} pos ${c.pos} maxSteps ${c.maxSteps}\n  engine ${JSON.stringify(ours)}\n  model  ${JSON.stringify(model)}`
      )
  }
}
console.log(`${cases.length} cases (seed ${SEED}): engine outcomes ${JSON.stringify(seen)}`)
console.log(differ === 0 ? 'the model and the engine agree on every case: outcome, end, captures and steps' : `${differ} DISAGREEMENTS`)
for (const s of shown) console.log(s)
process.exit(differ === 0 ? 0 : 1)
