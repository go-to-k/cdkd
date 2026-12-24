------------------------ MODULE CdkdLateApproval ------------------------
(* #9171. A deploy that must ask before a replacement asks once before it
   starts, naming what the plan shows as replaced. An update can still end
   in a replacement the plan showed as an update: AWS refuses it, or the
   provider replaces inside its own update. The provider's hook and the
   fallback both clear a replacement, and a retry clears it again.

   Cited files:
     src/deployment/deployment-approval.ts
     src/deployment/deploy-engine/update/late-approval.ts

   The question before the deploy: deployment-approval.ts#requireDeploymentApproval.
   Clear: late-approval.ts#askUnaskedReplacement, whose remembered answer is
   late-approval.ts#lateReplacementApproval.
   The resource's readers, allowChange and the state-prefix check are left
   out; the engine tests cover them. *)
EXTENDS Naturals

CONSTANTS KnowsListed,  \* FALSE: an unlisted replacement passes as if the plan had listed it
          Clears        \* how often one replacement is cleared: hook, retry, fallback
VARIABLES listed, answer, named, cleared, status
vars == <<listed, answer, named, cleared, status>>

Answers == {"none", "yes", "no"}

\* The question before the deploy, when the plan lists the replacement.
Init == /\ listed \in BOOLEAN
        /\ named = IF listed THEN 1 ELSE 0
        /\ answer \in IF listed THEN {"yes", "no"} ELSE {"none"}
        /\ cleared = 0
        /\ status = IF answer = "no" THEN "kept" ELSE "updating"

\* AWS makes the update in place, so nothing is replaced.
InPlace == /\ status = "updating" /\ cleared = 0
           /\ status' = "updated"
           /\ UNCHANGED <<listed, answer, named, cleared>>

Pass == /\ cleared' = cleared + 1
        /\ status' = IF cleared' = Clears THEN "replaced" ELSE "updating"

Clear == /\ status = "updating" /\ cleared < Clears
         /\ IF listed \/ ~KnowsListed \/ answer = "yes"
               THEN Pass /\ UNCHANGED <<listed, answer, named>>
               ELSE /\ named' = named + 1
                    /\ \/ answer' = "yes" /\ Pass
                       \/ answer' = "no" /\ status' = "kept" /\ UNCHANGED cleared
                    /\ UNCHANGED listed

Done == status \notin {"updating"} /\ UNCHANGED vars

Spec == Init /\ [][InPlace \/ Clear \/ Done]_vars

TypeOK == /\ listed \in BOOLEAN /\ answer \in Answers
          /\ named \in 0..Clears /\ cleared \in 0..Clears
          /\ status \in {"updating", "updated", "replaced", "kept"}
ReplacedOnlyAfterYes == status = "replaced" => answer = "yes"
AskedOnce == named <= 1
=========================================================================
