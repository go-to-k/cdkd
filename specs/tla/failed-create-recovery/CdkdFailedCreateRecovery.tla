--------------------- MODULE CdkdFailedCreateRecovery ---------------------
(* A Cloud Control CREATE whose handler reports FAILED with no identifier
   AFTER the service call succeeded (go-to-k/cdkd#8179).  Measured on
   `AWS::CloudFormation::TypeActivation` (us-east-1, 2026-12-12, CloudTrail
   beside the Cloud Control request status): ActivateType succeeded, the
   handler's DescribeType of the new type answered TypeNotFoundException in
   the same second (registry read-after-write lag), and the request ended
   FAILED / InternalFailure with no Identifier, 6 of about 50 creates.
   ActivateType is an upsert: over an alias already active it re-activates
   and resets TimeCreated (measured), so a TimeCreated at or after the
   request's acceptance is THIS request's activation.  A read during the lag
   may answer not-found, or, over an older activation, that older one.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/create.ts
     src/provisioning/cloud-control/failed-create-recovery.ts

   Code map:
     Handler  create.ts:126 waitForOperation; its FAILED event with no
              identifier is caught at create.ts:136
              recoverFailedCreateIdentifier (Recover = TRUE)
     Gate     failed-create-recovery.ts:148 only a code that leaves open
              that the handler acted is read
     Read     failed-create-recovery.ts:189 one DescribeType per poll;
              :208 a TimeCreated at or after acceptance (less the clock
              skew, :180) is adopted; :211 an older one is named, never
              adopted or touched
     Wait     failed-create-recovery.ts:217 the bound (Budget polls) and
              :219 one pause between reads; at the bound or on a Ctrl-C the
              type is named for a manual check

   AWS traits (per run):
     acted     the handler's ActivateType succeeded before it failed
     older     an older activation of the same name exists
     lag       reads that miss the new activation (0..LagBound): not found,
               or the older one when there is one
     fails     the handler's own read raced the lag (it reports FAILED)

   Recover = FALSE is main before #8179: the FAILED create is surfaced and
   nothing is recorded or named. *)
EXTENDS Naturals

CONSTANTS LagBound, Budget, Recover

VARIABLES acted, older, lag, fails, owner, phase, polls, result, named, activations

vars == <<acted, older, lag, fails, owner, phase, polls, result, named, activations>>

\* Who the name's current activation belongs to.
Owner(a, o) == IF a THEN "us" ELSE IF o THEN "other" ELSE "none"

Init ==
  /\ acted \in BOOLEAN /\ older \in BOOLEAN /\ lag \in 0..LagBound
  /\ fails \in BOOLEAN
  \* A handler that did not act always fails (it never reports SUCCESS).
  /\ (~acted) => fails
  /\ owner = Owner(acted, older)
  /\ activations = IF acted THEN 1 ELSE 0
  /\ phase = "create" /\ polls = 0 /\ result = "none" /\ named = FALSE

\* The handler's verdict.
Handler ==
  /\ phase = "create"
  /\ IF ~fails
       THEN /\ phase' = "done" /\ result' = "created"
       ELSE IF Recover
         THEN /\ phase' = "read" /\ result' = "none"
         ELSE /\ phase' = "done" /\ result' = "failed"
  /\ UNCHANGED <<acted, older, lag, fails, owner, polls, named, activations>>

\* One registry read and its verdict.  During the lag the read misses this
\* request's activation: not found, or the older one.
Read ==
  /\ phase = "read"
  /\ LET sees == IF acted /\ lag = 0 THEN "us"
                 ELSE IF older THEN "other"
                 ELSE "none"
     IN IF sees = "us"
          THEN /\ phase' = "done" /\ result' = "created" /\ UNCHANGED <<named, polls, lag>>
          ELSE IF sees = "other"
            THEN /\ phase' = "done" /\ result' = "failed" /\ named' = TRUE
                 /\ UNCHANGED <<polls, lag>>
            ELSE IF polls < Budget
              THEN /\ phase' = "wait" /\ polls' = polls + 1
                   /\ UNCHANGED <<result, named, lag>>
              ELSE /\ phase' = "done" /\ result' = "failed" /\ named' = TRUE
                   /\ UNCHANGED <<polls, lag>>
  /\ UNCHANGED <<acted, older, fails, owner, activations>>

\* The pause between reads: the lag may shrink (it need not).
Wait ==
  /\ phase = "wait"
  /\ lag' \in {lag, IF lag > 0 THEN lag - 1 ELSE 0}
  /\ phase' = "read"
  /\ UNCHANGED <<acted, older, fails, owner, polls, result, named, activations>>

\* A Ctrl-C during the pause: the type is named for a manual check.
Interrupt ==
  /\ phase = "wait"
  /\ phase' = "done" /\ result' = "failed" /\ named' = TRUE
  /\ UNCHANGED <<acted, older, lag, fails, owner, polls, activations>>

Done == phase = "done" /\ UNCHANGED vars

Next == Handler \/ Read \/ Wait \/ Interrupt \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ acted \in BOOLEAN /\ older \in BOOLEAN /\ lag \in 0..LagBound
  /\ fails \in BOOLEAN /\ owner \in {"us", "other", "none"}
  /\ phase \in {"create", "read", "wait", "done"}
  /\ polls \in 0..Budget
  /\ result \in {"none", "created", "failed"}
  /\ named \in BOOLEAN /\ activations \in 0..1

\* An activation this request made is never left untracked: it is recorded,
\* or named in a warning.
NeverUntracked ==
  (phase = "done" /\ owner = "us") => (result = "created" \/ named)
\* cdkd records only an activation this request made: an older one is never
\* adopted.
AdoptOnlyOurs == result = "created" => owner = "us"
\* Nothing re-activates.
NoReactivation == activations <= 1
=============================================================================
