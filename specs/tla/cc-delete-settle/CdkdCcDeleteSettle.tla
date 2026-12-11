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

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/delete.ts
     src/provisioning/cloud-control/handler-settle.ts

   Code map:
     Send     delete.ts:700 the DeleteResource of each attempt
     GiveUp   the handler's FAILED NotStabilized verdict
              (isUnsettledDeleteFailure, handler-settle.ts:90)
     Resend   delete.ts:854 re-sent while resends < Budget
              (UNSETTLED_DELETE_RESENDS, handler-settle.ts:95), after the
              wait at delete.ts:868
     Gone     a SUCCESS, or a re-send answered NotFound (the gone arm)
     Budget is per RESOURCE (takeUnsettledDeleteResend, handler-settle.ts:134):
     every caller that retries delete() shares it, so one run is this model.
     Not modelled: the 15 min window (UNSETTLED_DELETE_WINDOW_MS) that also
     ends the re-sends, and the --remove-protection latch a re-send keeps
     (both pinned by unit tests: handler-settle-8063.test.ts,
     cloud-control-remove-protection-compensate.test.ts).

   AWS traits (per run):
     pd       ticks the service still deletes after it accepted the delete
              (0..Bound)
     The handler may give up at any tick while the delete runs.

   ASSUMPTION (unmeasured beyond the samples above): the service finishes
   within Bound ticks, and Bound <= Budget, one tick per re-send wait.  The
   invariant holds BY that bound; a delete that outlasts every re-send still
   surfaces its NotStabilized, which the model does not count as a finding. *)
EXTENDS Naturals

CONSTANTS Bound, Budget

VARIABLES aws, pd, phase, resends, result

vars == <<aws, pd, phase, resends, result>>

Init ==
  /\ aws = "live" /\ pd \in 0..Bound
  /\ phase = "send" /\ resends = 0 /\ result = "none"

Tick ==
  /\ aws = "deleting" /\ pd > 0
  /\ pd' = pd - 1
  /\ aws' = IF pd = 1 THEN "gone" ELSE aws
  /\ UNCHANGED <<phase, resends, result>>

\* The delete is accepted (a re-send joins the running delete).
Send ==
  /\ phase = "send"
  /\ aws' = IF aws = "live" THEN (IF pd = 0 THEN "gone" ELSE "deleting") ELSE aws
  /\ phase' = "wait"
  /\ UNCHANGED <<pd, resends, result>>

Success ==
  /\ phase = "wait" /\ aws = "gone"
  /\ phase' = "done" /\ result' = "ok"
  /\ UNCHANGED <<aws, pd, resends>>

GiveUp ==
  /\ phase = "wait" /\ aws = "deleting"
  /\ IF resends < Budget
       THEN phase' = "delay" /\ resends' = resends + 1 /\ UNCHANGED result
       ELSE phase' = "done" /\ result' = "failed" /\ UNCHANGED resends
  /\ UNCHANGED <<aws, pd>>

\* The wait before the re-send: at least one tick of the delete passes.
Delay ==
  /\ phase = "delay"
  /\ pd' = IF pd > 0 THEN pd - 1 ELSE 0
  /\ aws' = IF aws = "deleting" /\ pd <= 1 THEN "gone" ELSE aws
  /\ phase' = "send"
  /\ UNCHANGED <<resends, result>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Send \/ Success \/ GiveUp \/ Delay \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in {"live", "deleting", "gone"} /\ pd \in 0..Bound
  /\ phase \in {"send", "wait", "delay", "done"}
  /\ resends \in 0..Budget /\ result \in {"none", "ok", "failed"}

\* An accepted delete the service completes is never reported failed.
NoFailedAcceptedDelete == result # "failed"
\* A success means the resource is gone.
OkMeansGone == result = "ok" => aws = "gone"
=============================================================================
