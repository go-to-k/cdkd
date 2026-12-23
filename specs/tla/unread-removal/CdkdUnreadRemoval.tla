-------------------------- MODULE CdkdUnreadRemoval --------------------------
(* Turning a feature off by removing its readable switch S together with its
   write-only settings W, on Cloud Control (#9041): a Cloud WAN attachment's
   NatGatewaySupport and NatGatewayRules, a Cognito pool's MfaConfiguration and
   EnabledMfas.  The handler ignores a lone removal of S and reports success, so
   cdkd also sends an empty W.  After a failed update the engine takes the
   previous side from a read of AWS, which shows S and never W.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/unsettled-convergence.ts
     src/provisioning/cc-unread-previous.ts
     src/provisioning/cc-nat-gateway-removals.ts
     src/provisioning/cc-cognito-removals.ts
     src/provisioning/cloud-control/failed-update-marks.ts
     src/provisioning/cloud-control/late-apply-settle.ts

   Code map:
     Previous   the record, or, with a key unsettled, what AWS answers: W is
                dropped (unsettled-convergence.ts#settleUnsettledPrevious).
     SendsEmpty the update step's choice (cc-nat-gateway-removals.ts#withNatGatewayRulesRemoved,
                cc-cognito-removals.ts#withCognitoMfaOff).  UseMarks = TRUE:
                an unsettled W counts too
                (cc-unread-previous.ts#mayBeHeld).
     Update     one deploy, or a rollback's revert, to template t.  It lands
                and succeeds, lands and fails, or fails before landing; a
                failure marks both keys and keeps the record
                (failed-update-marks.ts#markTouchedKeysOnFailure).
     A success over marked keys is confirmed by a read; with S still on it is
     sent again through the same step, and at the bound the keys stay marked
     (late-apply-settle.ts#confirmLateApplyRevert).

   Abstraction: S and W are always declared or removed together (the plan
   refuses the other removals), "on" stands for a live value, and nothing
   changes AWS out of band. *)
EXTENDS Naturals

CONSTANTS UseMarks, MaxUpdates

VARIABLES aws, rec, marked, n

vars == <<aws, rec, marked, n>>

Templates == {"on", "off"}

Init == aws = "off" /\ rec = "off" /\ marked = FALSE /\ n = 0

PreviousS == IF marked THEN aws ELSE rec
PreviousW == IF marked THEN "unread" ELSE rec

SendsEmpty == PreviousW = "on" \/ (UseMarks /\ marked)

\* What AWS holds once an update to t landed.
Landed(t) ==
  IF t = "on" THEN "on"
  ELSE IF PreviousS = "on" /\ SendsEmpty THEN "off" ELSE aws

Update(t) ==
  /\ n < MaxUpdates
  /\ t # rec \/ marked
  /\ n' = n + 1
  /\ \/ /\ aws' = Landed(t) /\ rec' = t
        /\ marked' = (marked /\ Landed(t) # t)
     \/ /\ aws' \in {aws, Landed(t)}
        /\ marked' = TRUE /\ UNCHANGED rec

Next == \E t \in Templates : Update(t)

Spec == Init /\ [][Next]_vars

TypeOK == aws \in Templates /\ rec \in Templates /\ marked \in BOOLEAN /\ n \in 0..MaxUpdates

(* A record naming nothing unsettled holds what AWS holds. *)
SettledIsApplied == ~marked => aws = rec

(* Whatever failed before, an update that removes both lands turned off. *)
RemovalTurnsOff == Landed("off") = "off"
=============================================================================
