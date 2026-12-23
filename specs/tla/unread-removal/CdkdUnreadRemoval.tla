-------------------------- MODULE CdkdUnreadRemoval --------------------------
(* Turning a feature off by removing its readable switch S together with its
   write-only settings W, on Cloud Control (#9041): a Cloud WAN attachment's
   NatGatewaySupport and NatGatewayRules, a Cognito pool's MfaConfiguration and
   EnabledMfas.  The handler ignores a lone removal of S and reports success, so
   cdkd also sends an empty W.  After a failed update the engine takes the
   previous side from a read of AWS, which shows S and never W.

   cdkd turns the feature off only on evidence that this stack owns it: a
   successful write recorded S and W, or a failed update that AWS accepted sent
   them AND AWS showed S off when the record was last written (the "seen off"
   condition).  Any other live feature stays on, with one warning.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/unsettled-convergence.ts
     src/provisioning/cc-unread-previous.ts
     src/provisioning/cc-switch-removals.ts
     src/provisioning/cc-cognito-removals.ts
     src/provisioning/cloud-control/failed-update-marks.ts
     src/provisioning/cloud-control/late-apply-settle.ts

   Code map:
     PreviousS, PreviousW
                the record, or, with a key unsettled, what AWS answers: W is
                dropped (unsettled-convergence.ts#settleUnsettledPrevious).
     SendsEmpty the update step's choice (cc-switch-removals.ts#switchOwner).
                Evidence = "owned" is the code; "marks" counts every unsettled
                W; "previous" asks the previous side alone.
     Update     one deploy, or a rollback's revert, to template t: applied and
                reported so, reported but never applied, or failed before or
                after landing.  A failure marks both keys and keeps the record
                (failed-update-marks.ts#markTouchedKeysOnFailure).  An update
                AWS refuses at once marks nothing: no step.
     Ignored    an owned removal still unapplied at the confirmation's bound
                leaves the marks and a record of both keys, so the evidence
                survives (cc-switch-removals.ts#withSwitchStillRecorded).
     ByHand     someone turns the feature on out of band.
     seen       observedProperties, refreshed by each success.

   Abstraction: S and W are always declared or removed together, and "on" stands
   for a live value; cc-unread-previous-9041.test.ts has the table of records
   that hold only one of them.  A deploy never takes MFA off on a failed attempt
   alone, which is stricter than AttemptTurnsOff; a rollback does.  A change by
   hand between the last record and the failed update is not visible to cdkd. *)
EXTENDS Naturals

CONSTANTS Evidence, MaxSteps

VARIABLES aws, rec, marked, seen, n

vars == <<aws, rec, marked, seen, n>>

Templates == {"on", "off"}

Init == aws \in Templates /\ rec = "off" /\ marked = FALSE /\ seen = aws /\ n = 0

PreviousS == IF marked THEN aws ELSE rec
PreviousW == IF marked THEN "unread" ELSE rec

SendsEmpty ==
  CASE Evidence = "previous" -> PreviousW = "on"
    [] Evidence = "marks"    -> PreviousW = "on" \/ marked
    [] Evidence = "owned"    -> rec = "on" \/ (marked /\ seen = "off")

\* What AWS holds once an update to t landed.
Landed(t) ==
  IF t = "on" THEN "on"
  ELSE IF PreviousS = "on" /\ SendsEmpty THEN "off" ELSE aws

Applied(t) == aws' = Landed(t) /\ rec' = t /\ marked' = FALSE /\ seen' = Landed(t)

Ignored(t) == t = "off" /\ aws = "on" /\ marked /\ SendsEmpty
              /\ rec' = "on" /\ seen' = aws /\ UNCHANGED <<aws, marked>>

Failed(t) == aws' \in {aws, Landed(t)} /\ marked' = TRUE /\ UNCHANGED <<rec, seen>>

Update(t) == /\ t # rec \/ marked
             /\ Applied(t) \/ Ignored(t) \/ Failed(t)

ByHand == aws' = "on" /\ UNCHANGED <<rec, marked, seen>>

Next == n < MaxSteps /\ n' = n + 1 /\ (ByHand \/ \E t \in Templates : Update(t))

Spec == Init /\ [][Next]_vars

TypeOK == /\ aws \in Templates /\ rec \in Templates /\ seen \in Templates
          /\ marked \in BOOLEAN /\ n \in 0..MaxSteps

(* A feature a successful write recorded is on, unless an update is unsettled. *)
RecordedIsApplied == ~marked /\ rec = "on" => aws = "on"

(* Whatever failed before, removing a recorded feature turns it off. *)
RecordedTurnsOff == rec = "on" => Landed("off") = "off"

(* So does removing one that only a failed update sent, if it was seen off. *)
AttemptTurnsOff == rec = "off" /\ marked /\ seen = "off" => Landed("off") = "off"

(* A feature that was on before this stack sent anything stays on. *)
LeavesUnowned == rec = "off" /\ aws = "on" /\ seen = "on" => Landed("off") = "on"
=============================================================================
