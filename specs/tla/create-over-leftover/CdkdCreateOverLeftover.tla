----------------------- MODULE CdkdCreateOverLeftover -----------------------
(* A deploy after an interrupted one, over the resource the interrupted create
   left (go-to-k/cdkd#8968).  The leftover holds something only one resource
   may hold (a VPC endpoint's private DNS name), so AWS refuses the new create
   until it is gone.  The rollback journal records the leftover's AWS-assigned
   id under the same logical id; another stack may have imported it since.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/create-over-leftover.ts
     src/deployment/rollback-executor/journaled-orphans/success-rule.ts

   Code map:
     Create    create-over-leftover.ts#createOverOwnLeftover its first and its
               second send, a replacement's create included; AWS refuses while
               the leftover holds the name
     Clear     create-over-leftover.ts#deleteOwnLeftover after a refusal: the
               leftover is deleted when no record holds it (Clears), and the
               create is sent again until AWS has released what it held
               (create-over-leftover.ts#createOnceReleased; left turns FALSE
               at the release, not when the delete is accepted)
     Settle    the successful deploy's pass over the journal: a leftover beside
               the new resource's record is another resource, as both ids are
               minted (success-rule.ts#recordIdentity, Distinct), and is
               deleted unless another stack holds it

   Per run:
     exclusive   the leftover makes AWS refuse the new create
     foreign     another stack's record holds the leftover

   Limits (not modelled): the interrupt itself; the leftover's delete failing
   (the refusal is then surfaced, as with foreign); AWS never releasing it
   within the cap; a second Ctrl-C.  ResumeCompletes is a safety property: no
   deploy ends failed over a leftover only this stack knows of. *)
EXTENDS Naturals

CONSTANTS Clears, Distinct, HolderCheck

VARIABLES exclusive, foreign, left, phase, sends, made

vars == <<exclusive, foreign, left, phase, sends, made>>

Init ==
  /\ exclusive \in BOOLEAN /\ foreign \in BOOLEAN
  /\ left = TRUE /\ phase = "create" /\ sends = 0 /\ made = FALSE

Create ==
  /\ phase = "create" /\ sends' = sends + 1
  /\ IF exclusive /\ left
       THEN /\ made' = FALSE
            /\ phase' = IF Clears /\ sends = 0 THEN "refused" ELSE "failed"
       ELSE /\ made' = TRUE /\ phase' = "settle"
  /\ UNCHANGED <<exclusive, foreign, left>>

Clear ==
  /\ phase = "refused"
  /\ IF HolderCheck /\ foreign
       THEN phase' = "failed" /\ UNCHANGED left
       ELSE phase' = "create" /\ left' = FALSE
  /\ UNCHANGED <<exclusive, foreign, sends, made>>

Settle ==
  /\ phase = "settle" /\ phase' = "done"
  /\ left' = (left /\ ~(Distinct /\ ~(HolderCheck /\ foreign)))
  /\ UNCHANGED <<exclusive, foreign, sends, made>>

Ended == phase \in {"done", "failed"}

Next == Create \/ Clear \/ Settle \/ (Ended /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ exclusive \in BOOLEAN /\ foreign \in BOOLEAN /\ left \in BOOLEAN
  /\ phase \in {"create", "refused", "settle", "done", "failed"}
  /\ sends \in 0..2 /\ made \in BOOLEAN

\* A deploy never ends failed over a leftover only this stack knows of.
ResumeCompletes == (phase = "failed") => foreign
\* A deploy that succeeded leaves no leftover of its own behind.
NoLeftoverAfterSuccess == (phase = "done" /\ ~foreign) => ~left
\* What another stack's record holds is never deleted.
NoForeignDelete == foreign => left
=============================================================================
