---------------------- MODULE CdkdDeclaredDestroyOrder ----------------------
(***************************************************************************)
(* Model of the order `cdkd destroy` picks for stacks that declare         *)
(* dependencies in the cloud assembly and also read each other's outputs   *)
(* (go-to-k/cdkd#9975).                                                    *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/analyzer/cross-stack-deps.ts                                      *)
(*   src/cli/commands/destroy/select-targets.ts                            *)
(*   src/cli/commands/destroy/helpers.ts                                   *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 Declared holds no cycle: CDK refuses one at synthesis. Reads is any *)
(*     set of reads. <<x, y>> says "x depends on y" or "x reads y".        *)
(*  A2 LeaveOut = TRUE keeps every declared edge and adds reads until each *)
(*     one left closes a cycle. Which reads go is left open. FALSE keeps   *)
(*     them all (main before #9975).                                       *)
(*  A3 The next stack is one whose consumers are all destroyed. If there   *)
(*     is none, any stack is next (the input-order fallback of             *)
(*     orderConsumersBeforeProducers, for any input order).                *)
(*  A4 Every destroy succeeds. A kept or failed consumer is                *)
(*     destroy-holdback's.                                                 *)
(***************************************************************************)
EXTENDS FiniteSets

CONSTANTS Stacks, LeaveOut

VARIABLES declared, kept, live, misordered

vars == <<declared, kept, live, misordered>>

Edges == {e \in Stacks \X Stacks : e[1] # e[2]}

RECURSIVE Closure(_)
Closure(E) ==
  LET step == E \cup {p \in Stacks \X Stacks :
                       \E m \in Stacks : <<p[1], m>> \in E /\ <<m, p[2]>> \in E} IN
  IF step = E THEN E ELSE Closure(step)

Acyclic(E) == \A s \in Stacks : <<s, s>> \notin Closure(E)

Maximal(K, D, R) ==
  /\ D \subseteq K
  /\ Acyclic(K)
  /\ \A e \in R \ K : ~Acyclic(K \cup {e})

Init ==
  /\ declared \in {D \in SUBSET Edges : Acyclic(D)}
  /\ \E reads \in SUBSET Edges :
       IF LeaveOut
       THEN kept \in {K \in SUBSET (declared \cup reads) : Maximal(K, declared, reads)}
       ELSE kept = declared \cup reads
  /\ live = Stacks
  /\ misordered = FALSE

Ready(s) == \A c \in live : <<c, s>> \notin kept

Destroy(s) ==
  /\ s \in live
  /\ Ready(s) \/ ~\E other \in live : Ready(other)
  /\ misordered' = (misordered \/ \E c \in live : <<c, s>> \in declared)
  /\ live' = live \ {s}
  /\ UNCHANGED <<declared, kept>>

Next == (\E s \in Stacks : Destroy(s)) \/ (live = {} /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(\E s \in Stacks : Destroy(s))

\* No stack goes while one that declares a dependency on it is still there.
DeclaredOrder == ~misordered

AllGone == <>(live = {})
================================================================================
