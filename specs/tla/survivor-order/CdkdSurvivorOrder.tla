------------------------ MODULE CdkdSurvivorOrder ------------------------
(* Reversing a one-copy link (an internet gateway attachment) that the deploy
   moved delete-first, whose old properties name a parent (the VPC) the same
   deploy replaced (go-to-k/cdkd#10046).  The parent's old copy is deleted only
   after the deploy succeeds (`deferred`), so a failed deploy leaves it alive
   unless someone else deletes it.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/plan/delete-first.ts
     src/deployment/rollback-executor/replaced-survivor.ts
     src/deployment/rollback-executor/replay-reverse-replacement.ts

   Code map:
     Ask        `oldCopiesExist`: the read of the old parent before the order
                is picked (Reads); `known` is its answer
     DeleteNew  `reversalOrder` delete-first: no block, or one the read lifted
     Create     the re-create of the old link.  AWS refuses it while the new
                link holds the gateway, and when the old parent is gone

   Trust = TRUE is a reversal that takes the journal's `deferred` mark as proof
   and reads nothing.  Not modelled: a parent deleted between the read and the
   create. *)
EXTENDS Naturals

CONSTANTS Reads, Trust

VARIABLES parent, mark, answers, link, known, phase
vars == <<parent, mark, answers, link, known, phase>>

Init ==
  /\ parent \in {"alive", "gone"} /\ mark \in {"deferred", "none"}
  /\ (mark = "none" => parent = "gone")
  /\ answers \in BOOLEAN
  /\ link = "new" /\ known = "unasked" /\ phase = "start"

Ask ==
  /\ phase = "start"
  /\ known' = IF Reads /\ mark = "deferred" /\ answers THEN parent ELSE "unknown"
  /\ phase' = IF Trust /\ mark = "deferred" THEN "deleteFirst"
              ELSE IF known' = "alive" THEN "deleteFirst" ELSE "create"
  /\ UNCHANGED <<parent, mark, answers, link>>

DeleteNew ==
  /\ phase = "deleteFirst" /\ link' = "none" /\ phase' = "create"
  /\ UNCHANGED <<parent, mark, answers, known>>

Create ==
  /\ phase = "create"
  /\ IF link = "none" /\ parent = "alive"
       THEN link' = "old" /\ phase' = "done"
       ELSE phase' = "failed" /\ UNCHANGED link
  /\ UNCHANGED <<parent, mark, answers, known>>

End == phase \in {"done", "failed"} /\ UNCHANGED vars

Next == Ask \/ DeleteNew \/ Create \/ End
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ parent \in {"alive", "gone"} /\ mark \in {"deferred", "none"} /\ answers \in BOOLEAN
  /\ link \in {"old", "new", "none"} /\ known \in {"unasked", "unknown", "alive", "gone"}
  /\ phase \in {"start", "deleteFirst", "create", "done", "failed"}

\* A parent AWS shows alive gets its link back.
LiveParentRestored == phase = "failed" => ~(parent = "alive" /\ answers)

\* A failed reversal leaves the gateway on the new parent.
LinkNeverLost == phase = "failed" => link = "new"
=============================================================================
