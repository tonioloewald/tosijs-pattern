/-
The kernel of tosijs-pattern's engine (`src/engine.ts`), as a total function.

Twelve of the engine's node kinds: the ones every other kind is built from or beside. Positions
are UTF-16 code units, as in JavaScript, so the same pattern and input give the same positions
here and in the shipping engine. Steps are counted exactly as `engine.ts` counts them, so the
two can be compared step for step.

The functions take `fuel`, a bound on recursion depth that exists only so Lean accepts them as
total. It is not the engine's step budget (`Cfg.maxSteps`); `Theorems.lean` shows the budget, not
the fuel, is what stops a run.
-/
namespace PatternSpec

/-- Inclusive code-point ranges. -/
abbrev Ranges := List (Nat × Nat)

inductive Node where
  /-- The exact text, as UTF-16 code units. -/
  | literal (text : List Nat)
  /-- One character in (or, negated, not in) the ranges. -/
  | chars (ranges : Ranges) (negated : Bool)
  | anyChar
  | sequence (items : List Node)
  /-- Ordered choice: the first option that matches. -/
  | oneOf (options : List Node)
  /-- Possessive repetition. `max = none` is unbounded. -/
  | rep (item : Node) (min : Nat) (max : Option Nat)
  | followedBy (item : Node)
  | notFollowedBy (item : Node)
  | capture (name : String) (item : Node)
  | atStart
  | atEnd
  /-- Everything up to the first place `item` matches. -/
  | upTo (item : Node)
  deriving Repr, Inhabited

/-- Each capture's span, in the order the engine merges them (a later one of the same name wins). -/
abbrev Caps := List (String × Nat × Nat)

structure Hit where
  stop : Nat
  caps : Caps
  deriving Repr, BEq

inductive Outcome where
  | hit (h : Hit)
  | miss
  /-- The step budget was exceeded (`PatternBudgetError`). -/
  | budget
  /-- The model's own recursion bound ran out. Never the engine's behaviour. -/
  | fuel
  deriving Repr, BEq

structure Cfg where
  input : Array Nat
  maxSteps : Nat

def isHigh (c : Nat) : Bool := 0xD800 ≤ c && c ≤ 0xDBFF
def isLow (c : Nat) : Bool := 0xDC00 ≤ c && c ≤ 0xDFFF

/-- The code point at `pos` and its width in code units (`String.prototype.codePointAt`). -/
def charAt (input : Array Nat) (pos : Nat) : Option (Nat × Nat) :=
  if pos < input.size then
    let c := input[pos]!
    if isHigh c && pos + 1 < input.size && isLow input[pos + 1]! then
      some ((c - 0xD800) * 0x400 + (input[pos + 1]! - 0xDC00) + 0x10000, 2)
    else some (c, 1)
  else none

def inRanges (ranges : Ranges) (cp : Nat) : Bool :=
  ranges.any fun r => r.1 ≤ cp && cp ≤ r.2

/-- `input.slice(pos, pos + text.length) === text`. -/
def hasText (input : Array Nat) (pos : Nat) (text : List Nat) : Bool :=
  pos + text.length ≤ input.size &&
    (List.range text.length).all fun i => input[pos + i]! == text[i]!

/-- `step(ctx, n)`: add, then compare with the budget. `none` is the budget error. -/
def charge (cfg : Cfg) (steps n : Nat) : Option Nat :=
  if steps + n > cfg.maxSteps then none else some (steps + n)

/-- Whether a repetition may try another item: `max === null || count < max`. -/
def repMore (max : Option Nat) (count : Nat) : Bool :=
  match max with
  | none => true
  | some m => count < m

/-- How a repetition ends: enough items, or a miss. Only "at most one" keeps its item's captures. -/
def repFinish (min : Nat) (max : Option Nat) (pos count : Nat) (last : Caps) (steps : Nat) :
    Outcome × Nat :=
  if count < min then (.miss, steps)
  else (.hit ⟨pos, if max == some 1 then last else []⟩, steps)

mutual

/-- `match(node, ctx, pos)`. Returns the outcome and the step count afterwards. -/
def matchNode (fuel : Nat) (cfg : Cfg) (node : Node) (pos steps : Nat) : Outcome × Nat :=
  match fuel with
  | 0 => (.fuel, steps)
  | fuel + 1 =>
    match charge cfg steps 1 with
    | none => (.budget, steps + 1)
    | some s =>
      match node with
      | .literal text =>
        match charge cfg s text.length with
        | none => (.budget, s + text.length)
        | some s' =>
          if hasText cfg.input pos text then (.hit ⟨pos + text.length, []⟩, s') else (.miss, s')
      | .chars ranges negated =>
        match charAt cfg.input pos with
        | none => (.miss, s)
        | some (cp, w) =>
          if inRanges ranges cp == negated then (.miss, s) else (.hit ⟨pos + w, []⟩, s)
      | .anyChar =>
        match charAt cfg.input pos with
        | none => (.miss, s)
        | some (_, w) => (.hit ⟨pos + w, []⟩, s)
      | .sequence items => matchSeq fuel cfg items pos s []
      | .oneOf options => matchAlt fuel cfg options pos s
      | .rep item min max => matchRep fuel cfg item min max pos 0 [] s
      | .followedBy item =>
        match matchNode fuel cfg item pos s with
        | (.hit _, s') => (.hit ⟨pos, []⟩, s')
        | (o, s') => (o, s')
      | .notFollowedBy item =>
        match matchNode fuel cfg item pos s with
        | (.hit _, s') => (.miss, s')
        | (.miss, s') => (.hit ⟨pos, []⟩, s')
        | (o, s') => (o, s')
      | .capture name item =>
        match matchNode fuel cfg item pos s with
        | (.hit h, s') => (.hit ⟨h.stop, h.caps ++ [(name, pos, h.stop)]⟩, s')
        | (o, s') => (o, s')
      | .atStart => (if pos == 0 then .hit ⟨pos, []⟩ else .miss, s)
      | .atEnd => (if pos == cfg.input.size then .hit ⟨pos, []⟩ else .miss, s)
      | .upTo item => matchUntil fuel cfg item pos s

/-- A sequence's items from `pos`, collecting captures. -/
def matchSeq (fuel : Nat) (cfg : Cfg) (items : List Node) (pos steps : Nat) (caps : Caps) :
    Outcome × Nat :=
  match fuel with
  | 0 => (.fuel, steps)
  | fuel + 1 =>
    match items with
    | [] => (.hit ⟨pos, caps⟩, steps)
    | item :: rest =>
      match matchNode fuel cfg item pos steps with
      | (.hit h, s) => matchSeq fuel cfg rest h.stop s (caps ++ h.caps)
      | (o, s) => (o, s)

/-- A choice's options in order: the first hit wins. -/
def matchAlt (fuel : Nat) (cfg : Cfg) (options : List Node) (pos steps : Nat) : Outcome × Nat :=
  match fuel with
  | 0 => (.fuel, steps)
  | fuel + 1 =>
    match options with
    | [] => (.miss, steps)
    | option :: rest =>
      match matchNode fuel cfg option pos steps with
      | (.miss, s) => matchAlt fuel cfg rest pos s
      | (o, s) => (o, s)

/-- A repetition's loop: `count` items matched so far, now at `pos`. -/
def matchRep (fuel : Nat) (cfg : Cfg) (item : Node) (min : Nat) (max : Option Nat)
    (pos count : Nat) (last : Caps) (steps : Nat) : Outcome × Nat :=
  match fuel with
  | 0 => (.fuel, steps)
  | fuel + 1 =>
    if repMore max count then
      match matchNode fuel cfg item pos steps with
      | (.hit h, s) =>
        -- A zero-width item would repeat forever; one empty match stands for the rest.
        if h.stop == pos then
          repFinish min max pos (if count + 1 < min then min else count + 1) h.caps s
        else matchRep fuel cfg item min max h.stop (count + 1) h.caps s
      | (.miss, s) => repFinish min max pos count last s
      | (o, s) => (o, s)
    else repFinish min max pos count last steps

/-- `until`'s scan: try `item` at each position from `pos` to the end of the input. -/
def matchUntil (fuel : Nat) (cfg : Cfg) (item : Node) (pos steps : Nat) : Outcome × Nat :=
  match fuel with
  | 0 => (.fuel, steps)
  | fuel + 1 =>
    if pos > cfg.input.size then (.miss, steps)
    else
      match charge cfg steps 1 with
      | none => (.budget, steps + 1)
      | some s =>
        match matchNode fuel cfg item pos s with
        | (.hit _, s') => (.hit ⟨pos, []⟩, s')
        | (.miss, s') => matchUntil fuel cfg item (pos + 1) s'
        | (o, s') => (o, s')

end

/-- A run from zero steps, with fuel no budget-respecting run can exhaust. -/
def run (cfg : Cfg) (node : Node) (pos : Nat) : Outcome × Nat :=
  matchNode (2 * cfg.maxSteps + 4) cfg node pos 0

end PatternSpec
