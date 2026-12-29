------------------------- MODULE CdkdCcDeleteSettle -------------------------
(* A Cloud Control DELETE whose handler accepts the delete and then stops
   waiting for it (go-to-k/cdkd#8063): `NotStabilized`, "Exceeded attempts to
   wait", while the service goes on deleting.  Measured on
   `AWS::VpcLattice::TargetGroup` (us-east-1, 2026-12-11): 2 of 5 deletes
   failed that way after 4-10 s, the target group read DELETE_IN_PROGRESS, and
   the same delete sent again succeeded (18-35 s).  CloudFormation's stack
   delete fails the same way (DELETE_FAILED); a second delete-stack succeeds.
   Before the fix cdkd surfaced the first verdict: `cdkd destroy` failed and
   left the VPC the target group sat in.

   And a handler that answers NotFound for a resource it did not delete
   (go-to-k/cdkd#8713): the `AWS::EC2::Host` handler answered FAILED /
   NotFound while the stack's own instance, deleted in the same level, was
   still on the host (us-east-1, 2026-12-20).  Before the fix cdkd dropped the
   record and the host stayed allocated.

   And a handler that answers NotFound for a resource the service owns and
   never deletes on its own (go-to-k/cdkd#8953): Customer Profiles refuses the
   delete of the object type `_order` as not found while every read returns it,
   and only its domain's delete removes it (us-east-1, 2026-12-22, 16 names).
   CloudFormation takes the NotFound as deleted.  Before the fix every
   `cdkd destroy` of the stack failed.

   And a handler that answers NotFound for a child whose parent is gone
   (go-to-k/cdkd#9694): Systems Manager keeps answering a read of a
   maintenance window task after its window is deleted, and every delete of
   the task is refused because the window does not exist (us-east-1,
   2026-12-29).  CloudFormation takes the NotFound as deleted.  Before the fix
   every `cdkd destroy` of the stack failed.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/delete.ts
     src/provisioning/cloud-control/handler-settle.ts
     src/provisioning/cloud-control/delete-false-not-found.ts
     src/provisioning/cloud-control/customer-profiles-built-in-object-type.ts
     src/provisioning/cloud-control/identifier-parent.ts

   Code map:
     Send     delete.ts#deleteThroughCloudControl the DeleteResource of each attempt
     GiveUp   the handler's FAILED NotStabilized verdict
              (handler-settle.ts#isUnsettledDeleteFailure)
     Resend   delete.ts#deleteThroughCloudControl re-sent while resends < Budget
              (handler-settle.ts#UNSETTLED_DELETE_RESENDS), after the
              wait at delete.ts#deleteThroughCloudControl
     FalseNotFound  the handler's NotFound while a holder keeps the resource
              (`held`).  ConfirmNotFound (main): delete.ts#deleteThroughCloudControl ->
              delete-false-not-found.ts#confirmDeleteNotFound reads the
              resource; one still read is re-sent while
              nfResends < NfBudget (FALSE_NOT_FOUND_RESENDS), else refused.
              Before #8713 the NotFound was taken as gone.
     AcceptBuiltIn (main)  delete-false-not-found.ts#confirmDeleteNotFound takes
              the NotFound as final for a type and name
              customer-profiles-built-in-object-type.ts#refusedBuiltInObjectType
              recognizes.  Before #8953 it was re-sent, then refused.
     AcceptParentGone (main)  delete-false-not-found.ts#confirmDeleteNotFound takes
              the NotFound as final when it is about a parent in the child's
              own identifier and that parent reads as gone
              (identifier-parent.ts#namedParentIsGone).  Before #9694 it was
              re-sent, then refused.
     Gone     a SUCCESS, or a re-send answered NotFound (the gone arm)
     Budget is per RESOURCE (handler-settle.ts#takeUnsettledDeleteResend):
     every caller that retries delete() shares it, so one run is this model.
     Not modelled: the 15 min window (UNSETTLED_DELETE_WINDOW_MS) that also
     ends the re-sends, and the --remove-protection latch a re-send keeps
     (both pinned by unit tests: handler-settle-8063.test.ts,
     cloud-control-remove-protection-compensate.test.ts).

   AWS traits (per run):
     pd       ticks the service still deletes after it accepted the delete
              (0..Bound)
     held     re-send waits a holder outside this delete (the stack's own
              instance on a Dedicated Host) keeps the resource (0..HoldBound);
              while it does, the handler refuses the delete and answers
              NotFound
     builtIn  the service owns the resource: every delete is refused with
              NotFound and it stays
     noParent the parent was deleted outside the run: every delete is refused
              with NotFound, and only reads still answer for the child
     The handler may give up at any tick while the delete runs.

   ASSUMPTION (unmeasured beyond the samples above): the service finishes
   within Bound ticks, and Bound <= Budget, one tick per re-send wait.  The
   invariant holds BY that bound; a delete that outlasts every re-send still
   surfaces its NotStabilized, which the model does not count as a finding.
   Likewise HoldBound <= NfBudget: a holder that outlasts every re-send is
   refused (result "failed"), never dropped. *)
EXTENDS Naturals

CONSTANTS Bound, Budget, HoldBound, NfBudget, ConfirmNotFound, AcceptBuiltIn,
          AcceptParentGone

VARIABLES aws, pd, phase, resends, result, held, nfResends, builtIn, noParent

vars == <<aws, pd, phase, resends, result, held, nfResends, builtIn, noParent>>

Init ==
  /\ aws = "live" /\ pd \in 0..Bound
  /\ phase = "send" /\ resends = 0 /\ result = "none"
  /\ held \in 0..HoldBound /\ nfResends = 0 /\ builtIn \in BOOLEAN
  /\ noParent \in BOOLEAN

Tick ==
  /\ aws = "deleting" /\ pd > 0
  /\ pd' = pd - 1
  /\ aws' = IF pd = 1 THEN "gone" ELSE aws
  /\ UNCHANGED <<phase, resends, result, held, nfResends, builtIn, noParent>>

\* The delete is accepted (a re-send joins the running delete), unless a
\* holder keeps the resource or the service owns it: then the handler refuses
\* it (FalseNotFound).
Send ==
  /\ phase = "send"
  /\ aws' = IF aws = "live" /\ held = 0 /\ ~builtIn /\ ~noParent THEN (IF pd = 0 THEN "gone" ELSE "deleting") ELSE aws
  /\ phase' = "wait"
  /\ UNCHANGED <<pd, resends, result, held, nfResends, builtIn, noParent>>

Success ==
  /\ phase = "wait" /\ aws = "gone"
  /\ phase' = "done" /\ result' = "ok"
  /\ UNCHANGED <<aws, pd, resends, held, nfResends, builtIn, noParent>>

GiveUp ==
  /\ phase = "wait" /\ aws = "deleting"
  /\ IF resends < Budget
       THEN phase' = "delay" /\ resends' = resends + 1 /\ UNCHANGED result
       ELSE phase' = "done" /\ result' = "failed" /\ UNCHANGED resends
  /\ UNCHANGED <<aws, pd, held, nfResends, builtIn, noParent>>

\* The handler's NotFound for a resource a holder keeps (#8713) or the
\* service owns (#8953), or for a child whose parent is gone (#9694).
FalseNotFound ==
  /\ phase = "wait" /\ aws = "live" /\ (held > 0 \/ builtIn \/ noParent)
  /\ IF ~ConfirmNotFound \/ (builtIn /\ AcceptBuiltIn) \/ (noParent /\ AcceptParentGone)
       THEN phase' = "done" /\ result' = "ok" /\ UNCHANGED nfResends
       ELSE IF nfResends < NfBudget
       THEN phase' = "delay" /\ nfResends' = nfResends + 1 /\ UNCHANGED result
       ELSE phase' = "done" /\ result' = "failed" /\ UNCHANGED nfResends
  /\ UNCHANGED <<aws, pd, resends, held, builtIn, noParent>>

\* The wait before the re-send: at least one tick of the delete passes, and
\* of the holder's release.
Delay ==
  /\ phase = "delay"
  /\ pd' = IF pd > 0 THEN pd - 1 ELSE 0
  /\ aws' = IF aws = "deleting" /\ pd <= 1 THEN "gone" ELSE aws
  /\ held' = IF held > 0 THEN held - 1 ELSE 0
  /\ phase' = "send"
  /\ UNCHANGED <<resends, result, nfResends, builtIn, noParent>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Send \/ Success \/ GiveUp \/ FalseNotFound \/ Delay \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in {"live", "deleting", "gone"} /\ pd \in 0..Bound
  /\ phase \in {"send", "wait", "delay", "done"}
  /\ resends \in 0..Budget /\ result \in {"none", "ok", "failed"}
  /\ held \in 0..HoldBound /\ nfResends \in 0..NfBudget
  /\ builtIn \in BOOLEAN /\ noParent \in BOOLEAN

\* An accepted delete the service completes, or the refusal of one it never
\* makes (#8953), is never reported failed.
NoFailedAcceptedDelete == result # "failed"
\* A success means the resource is gone: never a record dropped over a
\* resource still there (#8713), unless the service owns it and only its
\* parent's delete removes it, or its parent is already gone (#9694).
OkMeansGone == result = "ok" => aws = "gone" \/ builtIn \/ noParent
=============================================================================
