/-
`pattern-ref`: the model as a program. Reads one JSON case per line on stdin
(`{ pattern, input, pos, maxSteps }`, text as UTF-16 code units) and writes one JSON result per
line, so a harness can run the same cases on the shipping engine and compare.
-/
import Lean.Data.Json
import PatternSpec
open Lean PatternSpec

partial def nodeOfJson (j : Json) : Except String Node := do
  let kind ← j.getObjValAs? String "kind"
  let item : Except String Node := do nodeOfJson (← j.getObjVal? "item")
  let list (key : String) : Except String (List Node) := do
    (← j.getObjValAs? (Array Json) key).toList.mapM nodeOfJson
  match kind with
  | "literal" => return .literal (← j.getObjValAs? (Array Nat) "units").toList
  | "chars" =>
    let ranges ← j.getObjValAs? (Array (Array Nat)) "ranges"
    let negated := (j.getObjValAs? Bool "negated").toOption.getD false
    return .chars (ranges.toList.map fun r => (r[0]!, r[1]!)) negated
  | "anyChar" => return .anyChar
  | "sequence" => return .sequence (← list "items")
  | "oneOf" => return .oneOf (← list "options")
  | "repeat" =>
    let max ← match ← j.getObjVal? "max" with
      | .null => pure none
      | m => do pure (some (← fromJson? m : Nat))
    return .rep (← item) (← j.getObjValAs? Nat "min") max
  | "followedBy" => return .followedBy (← item)
  | "notFollowedBy" => return .notFollowedBy (← item)
  | "capture" => return .capture (← j.getObjValAs? String "name") (← item)
  | "start" => return .atStart
  | "end" => return .atEnd
  | "until" => return .upTo (← item)
  | other => throw s!"unsupported kind {other}"

def answer (line : String) : Except String Json := do
  let j ← Json.parse line
  let node ← nodeOfJson (← j.getObjVal? "pattern")
  let input ← j.getObjValAs? (Array Nat) "input"
  let pos ← j.getObjValAs? Nat "pos"
  let maxSteps ← j.getObjValAs? Nat "maxSteps"
  let (outcome, steps) := run { input, maxSteps } node pos
  let caps (c : Caps) : Json :=
    Json.arr (c.toArray.map fun (name, a, b) => Json.arr #[name, a, b])
  return match outcome with
    | .hit h => Json.mkObj [("outcome", "hit"), ("end", h.stop), ("caps", caps h.caps), ("steps", steps)]
    | .miss => Json.mkObj [("outcome", "miss"), ("steps", steps)]
    | .budget => Json.mkObj [("outcome", "budget"), ("steps", steps)]
    | .fuel => Json.mkObj [("outcome", "fuel"), ("steps", steps)]

partial def loop (stdin stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  if line.all Char.isWhitespace then return ← loop stdin stdout
  match answer line with
  | .ok j => stdout.putStrLn j.compress
  | .error e => stdout.putStrLn (Json.mkObj [("outcome", "error"), ("message", e)]).compress
  loop stdin stdout

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
