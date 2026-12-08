import PatternSpec.Engine

namespace PatternSpec

theorem charge_some {cfg : Cfg} {s n s' : Nat} (h : charge cfg s n = some s') :
    s' = s + n ∧ s + n ≤ cfg.maxSteps := by
  unfold charge at h
  split at h <;> simp_all <;> omega

theorem repFinish_steps (min : Nat) (max : Option Nat) (pos count : Nat) (last : Caps) (s : Nat) :
    (repFinish min max pos count last s).2 = s := by
  unfold repFinish; split <;> rfl

/-- Steps only ever go up: no path through the engine un-charges work. -/
theorem steps_mono (cfg : Cfg) : ∀ fuel,
    (∀ node pos s, s ≤ (matchNode fuel cfg node pos s).2) ∧
    (∀ items pos s caps, s ≤ (matchSeq fuel cfg items pos s caps).2) ∧
    (∀ options pos s, s ≤ (matchAlt fuel cfg options pos s).2) ∧
    (∀ item min max pos count last s, s ≤ (matchRep fuel cfg item min max pos count last s).2) ∧
    (∀ item pos s, s ≤ (matchUntil fuel cfg item pos s).2) := by
  intro fuel
  induction fuel with
  | zero => simp [matchNode, matchSeq, matchAlt, matchRep, matchUntil]
  | succ n ih =>
    obtain ⟨ihN, ihS, ihA, ihR, ihU⟩ := ih
    refine ⟨?_, ?_, ?_, ?_, ?_⟩
    · intro node pos s
      simp only [matchNode]
      split
      · simp
      · rename_i s1 h1
        have hc := charge_some h1
        cases node <;> simp only
        case literal text =>
          split
          · simp; omega
          · rename_i s2 h2
            have := charge_some h2
            split <;> simp <;> omega
        case chars ranges negated => (repeat' split) <;> simp <;> omega
        case anyChar => (repeat' split) <;> simp <;> omega
        case sequence items => have := ihS items pos s1 []; omega
        case oneOf options => have := ihA options pos s1; omega
        case rep item min max => have := ihR item min max pos 0 [] s1; omega
        case followedBy item =>
          have hN := ihN item pos s1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> simp at hN ⊢ <;> omega
        case notFollowedBy item =>
          have hN := ihN item pos s1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> simp at hN ⊢ <;> omega
        case capture name item =>
          have hN := ihN item pos s1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> simp at hN ⊢ <;> omega
        case atStart => simp; omega
        case atEnd => simp; omega
        case upTo item => have := ihU item pos s1; omega
    · intro items pos s caps
      cases items with
      | nil => simp [matchSeq]
      | cons item rest =>
        simp only [matchSeq]
        have hN := ihN item pos s
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h =>
          have := ihS rest h.stop s2 (caps ++ h.caps)
          simp at hN ⊢; omega
        | miss => simpa using hN
        | budget => simpa using hN
        | fuel => simpa using hN
    · intro options pos s
      cases options with
      | nil => simp [matchAlt]
      | cons option rest =>
        simp only [matchAlt]
        have hN := ihN option pos s
        rcases hres : matchNode n cfg option pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | miss =>
          have := ihA rest pos s2
          simp at hN ⊢; omega
        | hit h => simpa using hN
        | budget => simpa using hN
        | fuel => simpa using hN
    · intro item min max pos count last s
      simp only [matchRep]
      split
      · have hN := ihN item pos s
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h =>
          simp only
          split
          · simpa [repFinish_steps] using hN
          · have := ihR item min max h.stop (count + 1) h.caps s2
            simp at hN; omega
        | miss => simpa [repFinish_steps] using hN
        | budget => simpa using hN
        | fuel => simpa using hN
      · simp [repFinish_steps]
    · intro item pos s
      simp only [matchUntil]
      split
      · simp
      · split
        · simp
        · rename_i s1 h1
          have hc := charge_some h1
          have hN := ihN item pos s1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o with
          | hit h => simp at hN ⊢; omega
          | miss =>
            have := ihU item (pos + 1) s2
            simp at hN ⊢; omega
          | budget => simp at hN ⊢; omega
          | fuel => simp at hN ⊢; omega

theorem repFinish_not_budget (min : Nat) (max : Option Nat) (pos count : Nat) (last : Caps)
    (s : Nat) : (repFinish min max pos count last s).1 ≠ .budget := by
  unfold repFinish; split <;> simp

/-- Closes an arithmetic goal after tidying pairs and outcome tests. -/
local macro "fin" : tactic => `(tactic| ((try simp at *) <;> (try omega)))

/--
The budget is respected. From a step count within the budget, a run that does not report the
budget error never counts past `maxSteps`: the engine cannot do more work than its caller allowed
and then answer as if it had not.
-/
theorem within_budget (cfg : Cfg) : ∀ fuel,
    (∀ node pos s, s ≤ cfg.maxSteps →
      (matchNode fuel cfg node pos s).1 ≠ .budget → (matchNode fuel cfg node pos s).2 ≤ cfg.maxSteps) ∧
    (∀ items pos s caps, s ≤ cfg.maxSteps →
      (matchSeq fuel cfg items pos s caps).1 ≠ .budget → (matchSeq fuel cfg items pos s caps).2 ≤ cfg.maxSteps) ∧
    (∀ options pos s, s ≤ cfg.maxSteps →
      (matchAlt fuel cfg options pos s).1 ≠ .budget → (matchAlt fuel cfg options pos s).2 ≤ cfg.maxSteps) ∧
    (∀ item min max pos count last s, s ≤ cfg.maxSteps →
      (matchRep fuel cfg item min max pos count last s).1 ≠ .budget →
        (matchRep fuel cfg item min max pos count last s).2 ≤ cfg.maxSteps) ∧
    (∀ item pos s, s ≤ cfg.maxSteps →
      (matchUntil fuel cfg item pos s).1 ≠ .budget → (matchUntil fuel cfg item pos s).2 ≤ cfg.maxSteps) := by
  intro fuel
  induction fuel with
  | zero => simp [matchNode, matchSeq, matchAlt, matchRep, matchUntil]
  | succ n ih =>
    obtain ⟨ihN, ihS, ihA, ihR, ihU⟩ := ih
    refine ⟨?_, ?_, ?_, ?_, ?_⟩
    · intro node pos s hs
      simp only [matchNode]
      split
      · simp
      · rename_i s1 h1
        have hc := charge_some h1
        cases node <;> simp only
        case literal text =>
          split
          · simp
          · rename_i s2 h2
            have := charge_some h2
            split <;> fin
        case chars ranges negated => (repeat' split) <;> fin
        case anyChar => (repeat' split) <;> fin
        case sequence items => exact ihS items pos s1 [] (by omega)
        case oneOf options => exact ihA options pos s1 (by omega)
        case rep item min max => exact ihR item min max pos 0 [] s1 (by omega)
        case followedBy item =>
          have hN := ihN item pos s1 (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case notFollowedBy item =>
          have hN := ihN item pos s1 (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case capture name item =>
          have hN := ihN item pos s1 (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case atStart => fin
        case atEnd => fin
        case upTo item => exact ihU item pos s1 (by omega)
    · intro items pos s caps hs
      cases items with
      | nil => simp [matchSeq]; omega
      | cons item rest =>
        simp only [matchSeq]
        have hN := ihN item pos s hs
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h => exact ihS rest h.stop s2 (caps ++ h.caps) (by fin)
        | miss => fin
        | budget => fin
        | fuel => fin
    · intro options pos s hs
      cases options with
      | nil => simp [matchAlt]; omega
      | cons option rest =>
        simp only [matchAlt]
        have hN := ihN option pos s hs
        rcases hres : matchNode n cfg option pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | miss => exact ihA rest pos s2 (by fin)
        | hit h => fin
        | budget => fin
        | fuel => fin
    · intro item min max pos count last s hs
      simp only [matchRep]
      split
      · have hN := ihN item pos s hs
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h =>
          simp only
          split
          · intro _; rw [repFinish_steps]; fin
          · exact ihR item min max h.stop (count + 1) h.caps s2 (by fin)
        | miss => intro _; simp only [repFinish_steps]; fin
        | budget => fin
        | fuel => fin
      · intro _; rw [repFinish_steps]; exact hs
    · intro item pos s hs
      simp only [matchUntil]
      split
      · simp; omega
      · split
        · simp
        · rename_i s1 h1
          have hc := charge_some h1
          have hN := ihN item pos s1 (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o with
          | hit h => fin
          | miss => exact ihU item (pos + 1) s2 (by fin)
          | budget => fin
          | fuel => fin

theorem charAt_some {input : Array Nat} {pos cp w : Nat} (h : charAt input pos = some (cp, w)) :
    pos + w ≤ input.size := by
  unfold charAt at h
  split at h
  · dsimp only at h
    split at h
    · rename_i hc
      simp at h hc
      obtain ⟨_, rfl⟩ := h
      obtain ⟨⟨_, hlt⟩, _⟩ := hc
      omega
    · simp at h
      obtain ⟨_, rfl⟩ := h
      omega
  · simp at h

theorem hasText_le {input : Array Nat} {pos : Nat} {text : List Nat}
    (h : hasText input pos text = true) : pos + text.length ≤ input.size := by
  unfold hasText at h
  simp at h
  exact h.1

theorem repFinish_hit {min : Nat} {max : Option Nat} {pos count : Nat} {last : Caps} {s : Nat}
    {h : Hit} (hh : (repFinish min max pos count last s).1 = .hit h) : h.stop = pos := by
  unfold repFinish at hh
  split at hh <;> simp at hh
  subst hh; rfl

/--
A match stays inside the input and never ends before it starts: from a position within the
input, a hit ends at or after that position and at or before the input's end. So the engine
never reads past the text it was given, and repetition can only move forward.
-/
theorem hit_bounds (cfg : Cfg) : ∀ fuel,
    (∀ node pos s h, pos ≤ cfg.input.size → (matchNode fuel cfg node pos s).1 = .hit h →
      pos ≤ h.stop ∧ h.stop ≤ cfg.input.size) ∧
    (∀ items pos s caps h, pos ≤ cfg.input.size → (matchSeq fuel cfg items pos s caps).1 = .hit h →
      pos ≤ h.stop ∧ h.stop ≤ cfg.input.size) ∧
    (∀ options pos s h, pos ≤ cfg.input.size → (matchAlt fuel cfg options pos s).1 = .hit h →
      pos ≤ h.stop ∧ h.stop ≤ cfg.input.size) ∧
    (∀ item min max pos count last s h, pos ≤ cfg.input.size →
      (matchRep fuel cfg item min max pos count last s).1 = .hit h →
        pos ≤ h.stop ∧ h.stop ≤ cfg.input.size) ∧
    (∀ item pos s h, (matchUntil fuel cfg item pos s).1 = .hit h →
      pos ≤ h.stop ∧ h.stop ≤ cfg.input.size) := by
  intro fuel
  induction fuel with
  | zero => simp [matchNode, matchSeq, matchAlt, matchRep, matchUntil]
  | succ n ih =>
    obtain ⟨ihN, ihS, ihA, ihR, ihU⟩ := ih
    refine ⟨?_, ?_, ?_, ?_, ?_⟩
    · intro node pos s h hp
      simp only [matchNode]
      split
      · simp
      · rename_i s1 h1
        cases node <;> simp only
        case literal text =>
          intro hh
          split at hh
          · simp at hh
          · split at hh
            · rename_i ht
              have := hasText_le ht
              simp at hh; subst hh; constructor <;> fin
            · simp at hh
        case chars ranges negated =>
          intro hh
          split at hh
          · simp at hh
          · rename_i hch
            have := charAt_some hch
            split at hh
            · simp at hh
            · simp at hh; subst hh; constructor <;> fin
        case anyChar =>
          intro hh
          split at hh
          · simp at hh
          · rename_i hch
            have := charAt_some hch
            simp at hh; subst hh; constructor <;> fin
        case sequence items => exact ihS items pos s1 [] h hp
        case oneOf options => exact ihA options pos s1 h hp
        case rep item min max => exact ihR item min max pos 0 [] s1 h hp
        case followedBy item =>
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          cases o <;> intro hh <;> simp at hh
          subst hh; constructor <;> fin
        case notFollowedBy item =>
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          cases o <;> intro hh <;> simp at hh
          subst hh; constructor <;> fin
        case capture name item =>
          have hN := ihN item pos s1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> intro hh <;> simp at hh
          rename_i h'
          have := hN h' hp rfl
          subst hh; constructor <;> fin
        case atStart =>
          intro hh
          split at hh <;> simp at hh
          subst hh; constructor <;> fin
        case atEnd =>
          intro hh
          split at hh <;> simp at hh
          subst hh; constructor <;> fin
        case upTo item => exact ihU item pos s1 h
    · intro items pos s caps h hp
      cases items with
      | nil =>
        simp only [matchSeq]
        intro hh; simp at hh; subst hh; constructor <;> fin
      | cons item rest =>
        simp only [matchSeq]
        have hN := ihN item pos s
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h' =>
          have hb := hN h' hp rfl
          intro hh
          have := ihS rest h'.stop s2 (caps ++ h'.caps) h hb.2 hh
          constructor <;> omega
        | miss => intro hh; simp at hh
        | budget => intro hh; simp at hh
        | fuel => intro hh; simp at hh
    · intro options pos s h hp
      cases options with
      | nil => simp [matchAlt]
      | cons option rest =>
        simp only [matchAlt]
        have hN := ihN option pos s
        rcases hres : matchNode n cfg option pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | miss => exact ihA rest pos s2 h hp
        | hit h' =>
          intro hh; simp at hh; subst hh
          exact hN h' hp rfl
        | budget => intro hh; simp at hh
        | fuel => intro hh; simp at hh
    · intro item min max pos count last s h hp
      simp only [matchRep]
      split
      · have hN := ihN item pos s
        rcases hres : matchNode n cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN
        cases o with
        | hit h' =>
          have hb := hN h' hp rfl
          simp only
          split
          · intro hh
            have := repFinish_hit hh
            constructor <;> omega
          · intro hh
            have := ihR item min max h'.stop (count + 1) h'.caps s2 h hb.2 hh
            constructor <;> omega
        | miss =>
          intro hh
          have := repFinish_hit hh
          constructor <;> omega
        | budget => intro hh; simp at hh
        | fuel => intro hh; simp at hh
      · intro hh
        have := repFinish_hit hh
        constructor <;> omega
    · intro item pos s h
      simp only [matchUntil]
      split
      · simp
      · rename_i hle
        split
        · simp
        · rename_i s1 h1
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          cases o with
          | hit h' => intro hh; simp at hh; subst hh; constructor <;> fin
          | miss =>
            intro hh
            have := ihU item (pos + 1) s2 h hh
            constructor <;> omega
          | budget => intro hh; simp at hh
          | fuel => intro hh; simp at hh

theorem repFinish_not_fuel (min : Nat) (max : Option Nat) (pos count : Nat) (last : Caps)
    (s : Nat) : (repFinish min max pos count last s).1 ≠ .fuel := by
  unfold repFinish; split <;> simp

/-- Every visit to a node is paid for: unless the budget stops it, it counts at least one step. -/
theorem node_progress (cfg : Cfg) (n : Nat) (node : Node) (pos s : Nat)
    (hb : (matchNode (n + 1) cfg node pos s).1 ≠ .budget) :
    s + 1 ≤ (matchNode (n + 1) cfg node pos s).2 := by
  obtain ⟨mN, mS, mA, mR, mU⟩ := steps_mono cfg n
  rcases hch : charge cfg s 1 with _ | s1
  · simp [matchNode, hch] at hb
  · have hc := charge_some hch
    simp only [matchNode, hch] at hb ⊢
    cases node <;> simp only at hb ⊢
    case literal text =>
      split
      · simp; omega
      · rename_i s2 h2
        have := charge_some h2
        split <;> simp <;> omega
    case chars ranges negated => (repeat' split) <;> simp <;> omega
    case anyChar => (repeat' split) <;> simp <;> omega
    case sequence items => have := mS items pos s1 []; omega
    case oneOf options => have := mA options pos s1; omega
    case rep item min max => have := mR item min max pos 0 [] s1; omega
    case followedBy item =>
      have hN := mN item pos s1
      rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
      rw [hres] at hN
      cases o <;> simp at hN ⊢ <;> omega
    case notFollowedBy item =>
      have hN := mN item pos s1
      rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
      rw [hres] at hN
      cases o <;> simp at hN ⊢ <;> omega
    case capture name item =>
      have hN := mN item pos s1
      rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
      rw [hres] at hN
      cases o <;> simp at hN ⊢ <;> omega
    case atStart => simp; omega
    case atEnd => simp; omega
    case upTo item => have := mU item pos s1; omega

/--
The model's recursion bound is never what stops a run. With fuel of about twice the budget left
to spend, no call reports `fuel`: each level of recursion is paid for by at least one step, so
the step budget runs out first. This is what makes the fuel a proof device and not behaviour.
-/
theorem fuel_suffices (cfg : Cfg) : ∀ fuel,
    (∀ node pos s, s ≤ cfg.maxSteps → 2 * (cfg.maxSteps + 1 - s) + 1 ≤ fuel →
      (matchNode fuel cfg node pos s).1 ≠ .fuel) ∧
    (∀ items pos s caps, s ≤ cfg.maxSteps → 2 * (cfg.maxSteps + 1 - s) + 2 ≤ fuel →
      (matchSeq fuel cfg items pos s caps).1 ≠ .fuel) ∧
    (∀ options pos s, s ≤ cfg.maxSteps → 2 * (cfg.maxSteps + 1 - s) + 2 ≤ fuel →
      (matchAlt fuel cfg options pos s).1 ≠ .fuel) ∧
    (∀ item min max pos count last s, s ≤ cfg.maxSteps → 2 * (cfg.maxSteps + 1 - s) + 2 ≤ fuel →
      (matchRep fuel cfg item min max pos count last s).1 ≠ .fuel) ∧
    (∀ item pos s, s ≤ cfg.maxSteps → 2 * (cfg.maxSteps + 1 - s) + 2 ≤ fuel →
      (matchUntil fuel cfg item pos s).1 ≠ .fuel) := by
  intro fuel
  induction fuel with
  | zero => refine ⟨?_, ?_, ?_, ?_, ?_⟩ <;> intros <;> omega
  | succ n ih =>
    obtain ⟨ihN, ihS, ihA, ihR, ihU⟩ := ih
    refine ⟨?_, ?_, ?_, ?_, ?_⟩
    · intro node pos s hs hf
      rcases hch : charge cfg s 1 with _ | s1
      · simp [matchNode, hch]
      · have hc := charge_some hch
        simp only [matchNode, hch]
        cases node <;> simp only
        case literal text => (repeat' split) <;> simp
        case chars ranges negated => (repeat' split) <;> simp
        case anyChar => (repeat' split) <;> simp
        case sequence items => exact ihS items pos s1 [] (by omega) (by omega)
        case oneOf options => exact ihA options pos s1 (by omega) (by omega)
        case rep item min max => exact ihR item min max pos 0 [] s1 (by omega) (by omega)
        case followedBy item =>
          have hN := ihN item pos s1 (by omega) (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case notFollowedBy item =>
          have hN := ihN item pos s1 (by omega) (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case capture name item =>
          have hN := ihN item pos s1 (by omega) (by omega)
          rcases hres : matchNode n cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN
          cases o <;> fin
        case atStart => split <;> simp
        case atEnd => split <;> simp
        case upTo item => exact ihU item pos s1 (by omega) (by omega)
    · intro items pos s caps hs hf
      cases items with
      | nil => simp [matchSeq]
      | cons item rest =>
        simp only [matchSeq]
        obtain ⟨m, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
        have hN := ihN item pos s hs (by omega)
        have hW := (within_budget cfg (m + 1)).1 item pos s hs
        have hP := node_progress cfg m item pos s
        rcases hres : matchNode (m + 1) cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN hW hP
        cases o with
        | hit h =>
          simp at hW hP
          exact ihS rest h.stop s2 (caps ++ h.caps) (by omega) (by omega)
        | miss => simp
        | budget => simp
        | fuel => simp at hN
    · intro options pos s hs hf
      cases options with
      | nil => simp [matchAlt]
      | cons option rest =>
        simp only [matchAlt]
        obtain ⟨m, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
        have hN := ihN option pos s hs (by omega)
        have hW := (within_budget cfg (m + 1)).1 option pos s hs
        have hP := node_progress cfg m option pos s
        rcases hres : matchNode (m + 1) cfg option pos s with ⟨o, s2⟩
        rw [hres] at hN hW hP
        cases o with
        | miss =>
          simp at hW hP
          exact ihA rest pos s2 (by omega) (by omega)
        | hit h => simp
        | budget => simp
        | fuel => simp at hN
    · intro item min max pos count last s hs hf
      simp only [matchRep]
      split
      · obtain ⟨m, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
        have hN := ihN item pos s hs (by omega)
        have hW := (within_budget cfg (m + 1)).1 item pos s hs
        have hP := node_progress cfg m item pos s
        rcases hres : matchNode (m + 1) cfg item pos s with ⟨o, s2⟩
        rw [hres] at hN hW hP
        cases o with
        | hit h =>
          simp at hW hP
          simp only
          split
          · exact repFinish_not_fuel _ _ _ _ _ _
          · exact ihR item min max h.stop (count + 1) h.caps s2 (by omega) (by omega)
        | miss => exact repFinish_not_fuel _ _ _ _ _ _
        | budget => simp
        | fuel => simp at hN
      · exact repFinish_not_fuel _ _ _ _ _ _
    · intro item pos s hs hf
      simp only [matchUntil]
      split
      · simp
      · rcases hch : charge cfg s 1 with _ | s1
        · simp
        · have hc := charge_some hch
          simp only
          obtain ⟨m, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
          have hN := ihN item pos s1 (by omega) (by omega)
          have hW := (within_budget cfg (m + 1)).1 item pos s1 (by omega)
          have hP := node_progress cfg m item pos s1
          rcases hres : matchNode (m + 1) cfg item pos s1 with ⟨o, s2⟩
          rw [hres] at hN hW hP
          cases o with
          | hit h => simp
          | miss =>
            simp at hW hP
            exact ihU item (pos + 1) s2 (by omega) (by omega)
          | budget => simp
          | fuel => simp at hN

/-! ## What a run guarantees

`run` is the engine from zero steps. It is a function, so the same pattern, input and position
always give the same outcome, end, captures and step count (determinism needs no proof). -/

/-- A run ends in a hit, a miss, or the budget error. Nothing else is possible. -/
theorem run_total (cfg : Cfg) (node : Node) (pos : Nat) : (run cfg node pos).1 ≠ .fuel :=
  (fuel_suffices cfg _).1 node pos 0 (Nat.zero_le _) (by omega)

/-- A run that does not report the budget error did at most `maxSteps` steps. -/
theorem run_within_budget (cfg : Cfg) (node : Node) (pos : Nat)
    (h : (run cfg node pos).1 ≠ .budget) : (run cfg node pos).2 ≤ cfg.maxSteps :=
  (within_budget cfg _).1 node pos 0 (Nat.zero_le _) h

/-- A hit lies inside the input, at or after where the run started. -/
theorem run_bounds (cfg : Cfg) (node : Node) (pos : Nat) (h : Hit)
    (hp : pos ≤ cfg.input.size) (hh : (run cfg node pos).1 = .hit h) :
    pos ≤ h.stop ∧ h.stop ≤ cfg.input.size :=
  (hit_bounds cfg _).1 node pos 0 h hp hh

end PatternSpec

#print axioms PatternSpec.run_total
#print axioms PatternSpec.run_within_budget
#print axioms PatternSpec.run_bounds
