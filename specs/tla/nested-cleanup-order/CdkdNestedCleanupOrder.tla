------------------------ MODULE CdkdNestedCleanupOrder ------------------------
(***************************************************************************)
(* The cleanup after a successful `cdkd deploy`: a stack's own old         *)
(* resources and the queued cleanups of its nested stacks, deleted in the  *)
(* order the old template's dependencies ask for (go-to-k/cdkd#9633).      *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/deployment/deploy-engine/replacement/cleanup-order.ts             *)
(*   src/deployment/deploy-engine/replacement/deferred-deletes.ts          *)
(*   src/deployment/deploy-engine/nested-cleanup.ts                        *)
(*   src/deployment/nested-cleanup-scope.ts                                *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 Entries 1..N are rows of one old template: a nested stack with a    *)
(*     queued cleanup, or an old resource the stack deletes itself. An     *)
(*     entry depends only on lower ones (a template has no cycle). Which   *)
(*     entries are nested and what each depends on are chosen at Init, so  *)
(*     one config covers every template of N entries.                      *)
(*  A2 A nested stack's cleanup is one step: its own order is the same     *)
(*     model one level down.                                               *)
(*  A3 AWS refuses to delete what a live entry still uses, and the refused *)
(*     entry stays for the run ("kept"). In the code a refused delete is   *)
(*     sent again a few times, which only helps when the user goes first   *)
(*     anyway.                                                             *)
(*  A4 The order between a stack's own resources was right before #9633,   *)
(*     so own-to-own waits are the same under both rules. Records of two   *)
(*     template generations can disagree and make a cycle; the code drops  *)
(*     one edge of it (unit test), and it is outside the model.            *)
(*     An old copy also waits for the removal whose id it shares, an edge  *)
(*     added last and only where it closes no cycle (unit test).           *)
(*  A5 Order = "childFirst": every nested cleanup, in any order, then the  *)
(*     stack's own deletes (main before #9633). "place": a nested cleanup  *)
(*     waits for what depended on its row, what the row depended on waits  *)
(*     for it, and an own resource no nested cleanup waits for goes after  *)
(*     every nested cleanup. The code lets the other own resources wait    *)
(*     for unrelated nested cleanups too, where that makes no cycle (unit  *)
(*     test). That only delays a delete, so it is left out here.           *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS N, Order

ASSUME N \in 1..5
ASSUME Order \in {"childFirst", "place"}

VARIABLES nested, deps, status

vars == <<nested, deps, status>>

E == 1..N

Users(x) == {y \in E : x \in deps[y]}

RECURSIVE Above(_, _)
Above(S, k) == IF k = 0 THEN S ELSE Above(S \cup UNION {Users(x) : x \in S}, k - 1)

\* What some nested cleanup waits for.
First == Above(UNION {Users(x) : x \in nested}, N)

Waits(x) ==
  IF Order = "childFirst"
    THEN IF x \in nested THEN {} ELSE nested \cup (Users(x) \ nested)
    ELSE Users(x) \cup (IF x \in nested \cup First THEN {} ELSE nested)

Init ==
  /\ nested \in SUBSET E
  /\ deps \in [E -> SUBSET E]
  /\ \A x \in E : \A y \in deps[x] : y < x
  /\ status = [x \in E |-> "live"]

Delete(x) ==
  /\ status[x] = "live"
  /\ \A y \in Waits(x) : status[y] # "live"
  /\ status' = [status EXCEPT ![x] =
       IF \E y \in Users(x) : status[y] # "gone" THEN "kept" ELSE "gone"]
  /\ UNCHANGED <<nested, deps>>

Done == \A x \in E : status[x] # "live"

Next == (\E x \in E : Delete(x)) \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(\E x \in E : Delete(x))

TypeOK ==
  /\ nested \subseteq E
  /\ status \in [E -> {"live", "gone", "kept"}]

\* No delete is refused, so nothing of the old template stays in AWS.
NothingKept == \A x \in E : status[x] # "kept"

\* An own resource goes after every nested cleanup unless one waits for it.
ChildFirstOtherwise ==
  \A x \in E \ (nested \cup First) :
    status[x] # "live" => \A y \in nested : status[y] # "live"

\* The added waits make no cycle (TLC's deadlock check reports one too).
Finishes == <>Done
================================================================================
