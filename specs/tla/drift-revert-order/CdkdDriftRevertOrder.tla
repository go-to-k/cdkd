------------------------- MODULE CdkdDriftRevertOrder -------------------------
(***************************************************************************)
(* Model of the order `drift --revert` updates drifted resources in        *)
(* (go-to-k/cdkd#9847).                                                    *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/cli/commands/drift/plan.ts                                        *)
(*   src/cli/commands/drift/revert.ts                                      *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 <<x, y>> in deps reads "x depends on y", as state records it. The   *)
(*     records can hold a cycle (recorded-cycle/).                         *)
(*  A2 AWS refuses the update of x while something x depends on, other     *)
(*     than a member of its own cycle, is still drifted.                   *)
(*  A3 An update can also fail for a reason of its own (Broken). What      *)
(*     depends on it still runs, and may be refused.                       *)
(*  A4 Ordered = TRUE is plan.ts#runInDependencyOrder. FALSE starts any    *)
(*     task while a slot is free (main before #9847).                      *)
(*  A5 A run that no signal stops. A stopped one is a prefix of a run here *)
(*     (held-interrupt/), so the invariant holds and Finishes does not.    *)
(***************************************************************************)
EXTENDS FiniteSets, Naturals

CONSTANTS Resources, Slots, Ordered

VARIABLES deps, drifted, broken, pending, running, refused

vars == <<deps, drifted, broken, pending, running, refused>>

Edges == {e \in Resources \X Resources : e[1] # e[2]}

RECURSIVE Closure(_)
Closure(E) ==
  LET step == E \cup {p \in Resources \X Resources :
                       \E m \in Resources : <<p[1], m>> \in E /\ <<m, p[2]>> \in E} IN
  IF step = E THEN E ELSE Closure(step)

Needs(r) == {o \in Resources \ {r} : <<r, o>> \in Closure(deps) /\ <<o, r>> \notin Closure(deps)}

Init ==
  /\ deps \in SUBSET Edges
  /\ drifted \in SUBSET Resources
  /\ broken \in SUBSET drifted
  /\ pending = drifted
  /\ running = {}
  /\ refused = {}

Start(r) ==
  /\ r \in pending
  /\ Cardinality(running) < Slots
  /\ Ordered => Needs(r) \cap (pending \cup running) = {}
  /\ pending' = pending \ {r}
  /\ running' = running \cup {r}
  /\ refused' = IF Needs(r) \cap drifted # {} THEN refused \cup {r} ELSE refused
  /\ UNCHANGED <<deps, drifted, broken>>

End(r) ==
  /\ r \in running
  /\ running' = running \ {r}
  /\ drifted' = IF r \in broken \/ r \in refused THEN drifted ELSE drifted \ {r}
  /\ UNCHANGED <<deps, broken, pending, refused>>

Done == pending = {} /\ running = {}

Next == (\E r \in Resources : Start(r) \/ End(r)) \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(\E r \in Resources : Start(r) \/ End(r))

\* With no update that fails on its own, one run reverts everything.
OneRunReverts == broken = {} => refused = {}

\* A recorded cycle or a failed update never holds the run.
Finishes == <>Done
================================================================================
