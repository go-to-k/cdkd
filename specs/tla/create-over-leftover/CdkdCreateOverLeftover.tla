----------------------- MODULE CdkdCreateOverLeftover -----------------------
(* A deploy after an interrupted one, over the resource the interrupted create
   left (go-to-k/cdkd#8968).  The leftover holds something only one resource
   may hold (a VPC endpoint's private DNS name), so AWS refuses the new create
   until it is gone.  The rollback journal records the leftover's AWS-assigned
   id under the same logical id; another stack may have imported it since.

   A custom resource's handler refuses nothing and can make the same thing on
   every Create, so its leftover is deleted before the new Create: a Delete
   sent after it would remove what the new Create made (go-to-k/cdkd#9792).

   AWS accepts a NAT gateway's create and fails it minutes later over the
   Elastic IP the leftover holds, so there is no refusal to act on: its leftover
   is deleted before the create too (go-to-k/cdkd#9977).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/create-over-leftover.ts
     src/deployment/rollback-executor/journaled-orphans/success-rule.ts

   Code map:
     Create    create-over-leftover.ts#createOverOwnLeftover its first and its
               second send, a replacement's create included; AWS refuses while
               the leftover holds the name
     Before    create-over-leftover.ts#deleteLeftoverFirst a custom
               resource's leftover, before its Create (DeleteFirst), and that of
               a type in FAILS_AFTER_ACCEPTING (LateFirst); a Delete that fails
               does not stop the deploy; once a sibling has failed, no Create
               is sent after it
     Clear     create-over-leftover.ts#deleteOwnLeftover after a refusal: the
               leftover is deleted when no record holds it (Clears), and the
               create is sent again until AWS has released what it held
               (create-over-leftover.ts#createOnceReleased; left turns FALSE
               at the release, not when the delete is accepted)
     Settle    the successful deploy's pass over the journal: a leftover beside
               the new resource's record is another resource, as both ids are
               minted (success-rule.ts#recordIdentity, Distinct), and is
               deleted unless another stack holds it.  A custom resource's
               two ids prove nothing, so its leftover is kept and reported
               (CustomSettles = FALSE)

   Per run:
     exclusive   the leftover makes AWS refuse the new create
     foreign     another stack's record holds the leftover; never for a custom
                 resource, whose equal id elsewhere names nothing of its
                 handler's
     late        AWS accepts the create over the leftover and then fails it
     custom      the resource is a custom resource
     shared      its handler makes the same thing on every Create
     delFails    the Delete before the Create fails

   Limits (not modelled): a custom resource the template dropped, whose Delete
   goes before the handler's (no Create follows it); the interrupt itself; a NAT gateway
   leftover whose delete fails; the leftover's delete failing
   (the refusal is then surfaced, as with foreign); AWS never releasing it
   within the cap; a second Ctrl-C.  ResumeCompletes is a safety property: no
   deploy ends failed over a leftover only this stack knows of. *)
EXTENDS Naturals

CONSTANTS Clears, Distinct, HolderCheck, DeleteFirst, LateFirst, CustomSettles

VARIABLES exclusive, foreign, late, custom, shared, delFails, left, phase, sends, made

run == <<exclusive, foreign, late, custom, shared, delFails>>
vars == <<run, left, phase, sends, made>>

Init ==
  /\ exclusive \in BOOLEAN /\ foreign \in BOOLEAN
  /\ custom \in BOOLEAN /\ shared \in BOOLEAN /\ delFails \in BOOLEAN
  /\ late \in BOOLEAN /\ (late => exclusive)
  /\ custom => ~exclusive /\ ~foreign
  /\ (shared \/ delFails) => custom
  /\ left = TRUE /\ sends = 0 /\ made = FALSE
  /\ phase = IF (custom /\ DeleteFirst) \/ (late /\ LateFirst) THEN "before" ELSE "create"

Before ==
  /\ phase = "before" /\ phase' = "create"
  /\ left' = (left /\ (delFails \/ (HolderCheck /\ foreign)))
  /\ UNCHANGED <<run, sends, made>>

Create ==
  /\ phase = "create" /\ sends' = sends + 1
  /\ IF exclusive /\ left
       THEN /\ made' = FALSE
            /\ phase' = IF Clears /\ ~late /\ sends = 0 THEN "refused" ELSE "failed"
       ELSE /\ made' = TRUE /\ phase' = "settle"
  /\ UNCHANGED <<run, left>>

Clear ==
  /\ phase = "refused"
  /\ IF HolderCheck /\ foreign
       THEN phase' = "failed" /\ UNCHANGED left
       ELSE phase' = "create" /\ left' = FALSE
  /\ UNCHANGED <<run, sends, made>>

Settles == ~(HolderCheck /\ foreign) /\ IF custom THEN CustomSettles ELSE Distinct

Settle ==
  /\ phase = "settle" /\ phase' = "done"
  /\ left' = (left /\ ~Settles)
  /\ made' = (made /\ ~(left /\ Settles /\ shared))
  /\ UNCHANGED <<run, sends>>

Ended == phase \in {"done", "failed"}

Next == Before \/ Create \/ Clear \/ Settle \/ (Ended /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ exclusive \in BOOLEAN /\ foreign \in BOOLEAN /\ left \in BOOLEAN
  /\ late \in BOOLEAN /\ custom \in BOOLEAN /\ shared \in BOOLEAN
  /\ delFails \in BOOLEAN /\ phase \in {"before", "create", "refused", "settle", "done", "failed"}
  /\ sends \in 0..2 /\ made \in BOOLEAN

\* A deploy never ends failed over a leftover only this stack knows of.
ResumeCompletes == (phase = "failed") => foreign
\* A deploy that succeeded leaves no leftover of its own behind.
NoLeftoverAfterSuccess == (phase = "done" /\ ~foreign /\ ~delFails) => ~left
\* What a successful deploy made is still there when it ends.
MadeSurvives == (phase = "done") => made
\* What another stack's record holds is never deleted.
NoForeignDelete == foreign => left
=============================================================================
