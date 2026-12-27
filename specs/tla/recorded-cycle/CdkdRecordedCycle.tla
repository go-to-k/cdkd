-------------------------- MODULE CdkdRecordedCycle --------------------------
(***************************************************************************)
(* Model of a destroy that orders its deletes by the dependencies state    *)
(* records, after a deploy that failed partway (go-to-k/cdkd#9519).        *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/analyzer/recorded-dependency-cycles.ts                            *)
(*   src/cli/commands/destroy-runner/under-lock-steps.ts                   *)
(*   src/deployment/deploy-engine/record-shape.ts                          *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 Old and New are the dependencies of the two templates, each without *)
(*     a cycle. <<x, y>> reads "x depends on y".                           *)
(*  A2 The deploy fails after updating Updated, any set of resources: they *)
(*     record New, every other one keeps Old.                              *)
(*  A3 LeaveOut = TRUE leaves out edges until the rest hold no cycle, and  *)
(*     none that closes no cycle. Which edge goes is left open. FALSE is   *)
(*     the refusal (main before #9519).                                    *)
(*  A4 Every delete succeeds. A failed delete is destroy-holdback's.       *)
(***************************************************************************)
EXTENDS FiniteSets

CONSTANTS Resources, LeaveOut

VARIABLES recorded, kept, live, refused

vars == <<recorded, kept, live, refused>>

Edges == {e \in Resources \X Resources : e[1] # e[2]}

RECURSIVE Closure(_)
Closure(E) ==
  LET step == E \cup {p \in Resources \X Resources :
                       \E m \in Resources : <<p[1], m>> \in E /\ <<m, p[2]>> \in E} IN
  IF step = E THEN E ELSE Closure(step)

Acyclic(E) == \A r \in Resources : <<r, r>> \notin Closure(E)

Mixed(old, new, updated) ==
  {e \in old : e[1] \notin updated} \cup {e \in new : e[1] \in updated}

Maximal(K, E) == Acyclic(K) /\ \A e \in E \ K : ~Acyclic(K \cup {e})

Init ==
  /\ \E old, new \in {E \in SUBSET Edges : Acyclic(E)}, updated \in SUBSET Resources :
       recorded = Mixed(old, new, updated)
  /\ live = Resources
  /\ IF LeaveOut
     THEN /\ kept \in {K \in SUBSET recorded : Maximal(K, recorded)}
          /\ refused = FALSE
     ELSE /\ kept = recorded
          /\ refused = ~Acyclic(recorded)

Delete(r) ==
  /\ ~refused
  /\ r \in live
  /\ \A d \in live : <<d, r>> \notin kept
  /\ live' = live \ {r}
  /\ UNCHANGED <<recorded, kept, refused>>

Next == (\E r \in Resources : Delete(r)) \/ (live = {} /\ UNCHANGED vars)
          \/ (refused /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(\E r \in Resources : Delete(r))

NeverRefused == ~refused

\* Records without a cycle keep every edge, so an ordinary destroy's order is unchanged.
OrdinaryOrderKept == Acyclic(recorded) => kept = recorded

AllGone == <>(live = {})
================================================================================
