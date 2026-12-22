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
     Handler  create.ts#waitForOperation; its FAILED event with no
              identifier is caught at create.ts#createInIdLogScope
              recoverFailedCreateIdentifier (Recover = TRUE)
     Gate     failed-create-recovery.ts#recoverFailedCreateIdentifier only a code that leaves open
              that the handler acted is read
     Read     failed-create-recovery.ts#recoverFailedCreateIdentifier one DescribeType per poll;
              a TimeCreated at or after acceptance (less the clock
              skew) is adopted; an older one is polled like a
              miss (PollOnOlder = TRUE)
     Wait     failed-create-recovery.ts#recoverFailedCreateIdentifier the bound (Budget polls) and
              one pause between reads; at the bound or on a Ctrl-C the
              type is named as possibly this request's, with the rule to
              check it by (#recoverFailedCreateIdentifier)

   AWS traits (per run):
     acted     the handler's ActivateType succeeded before it failed
     older     an older activation of the same name exists
     lag       reads that miss the new activation (0..LagBound): not found,
               or the older one when there is one
     fails     the handler's own read raced the lag (it reports FAILED)

   Limits (not modelled):
     - No action re-activates: the recovery only reads.
     - The TimeCreated / clock-skew comparison is abstracted to "the read
       shows this request's activation" (acted /\ lag = 0), so AdoptOnlyOurs
       holds by construction; the timestamp rule is pinned by the unit
       property test instead.
     - No other writer upserts the same alias after acceptance: the
       timestamp rule cannot tell that writer from this request, and the
       successful create's upsert has the same exposure.
     - A code the engine replays (handler Throttling, or an ambiguous code
       whose text matches a retry pattern; failed-create-recovery.ts#recoverFailedCreateIdentifier)
       is outside the model: one read, a warning naming the type, and a
       successful replay's upsert records it.

   Recover = FALSE is main before #8179: the FAILED create is surfaced and
   nothing is recorded or named.  PollOnOlder = FALSE is this PR's first
   revision: the first older read named the type as not this request's. *)
EXTENDS Naturals

CONSTANTS LagBound, Budget, Recover, PollOnOlder

VARIABLES acted, older, lag, fails, owner, phase, polls, result, named

vars == <<acted, older, lag, fails, owner, phase, polls, result, named>>

\* Who the name's current activation belongs to.
Owner(a, o) == IF a THEN "us" ELSE IF o THEN "other" ELSE "none"

Init ==
  /\ acted \in BOOLEAN /\ older \in BOOLEAN /\ lag \in 0..LagBound
  /\ fails \in BOOLEAN
  \* A handler that did not act always fails (it never reports SUCCESS).
  /\ (~acted) => fails
  /\ owner = Owner(acted, older)
  /\ phase = "create" /\ polls = 0 /\ result = "none" /\ named = "none"

\* The handler's verdict.
Handler ==
  /\ phase = "create"
  /\ IF ~fails
       THEN /\ phase' = "done" /\ result' = "created"
       ELSE IF Recover
         THEN /\ phase' = "read" /\ result' = "none"
         ELSE /\ phase' = "done" /\ result' = "failed"
  /\ UNCHANGED <<acted, older, lag, fails, owner, polls, named>>

\* One registry read and its verdict.  During the lag the read misses this
\* request's activation: not found, or the older one.  `named` records how a
\* warning names the type: "maybe-ours" (with the rule to check it by) or
\* "other" (as not this request's).
Read ==
  /\ phase = "read"
  /\ LET sees == IF acted /\ lag = 0 THEN "us"
                 ELSE IF older THEN "other"
                 ELSE "none"
     IN IF sees = "us"
          THEN /\ phase' = "done" /\ result' = "created" /\ UNCHANGED <<named, polls, lag>>
          ELSE IF sees = "other" /\ ~PollOnOlder
            THEN /\ phase' = "done" /\ result' = "failed" /\ named' = "other"
                 /\ UNCHANGED <<polls, lag>>
            ELSE IF polls < Budget
              THEN /\ phase' = "wait" /\ polls' = polls + 1
                   /\ UNCHANGED <<result, named, lag>>
              ELSE /\ phase' = "done" /\ result' = "failed" /\ named' = "maybe-ours"
                   /\ UNCHANGED <<polls, lag>>
  /\ UNCHANGED <<acted, older, fails, owner>>

\* The pause between reads: the lag may shrink (it need not).
Wait ==
  /\ phase = "wait"
  /\ lag' \in {lag, IF lag > 0 THEN lag - 1 ELSE 0}
  /\ phase' = "read"
  /\ UNCHANGED <<acted, older, fails, owner, polls, result, named>>

\* A Ctrl-C during the pause: the type is named for a manual check.
Interrupt ==
  /\ phase = "wait"
  /\ phase' = "done" /\ result' = "failed" /\ named' = "maybe-ours"
  /\ UNCHANGED <<acted, older, lag, fails, owner, polls>>

Done == phase = "done" /\ UNCHANGED vars

Next == Handler \/ Read \/ Wait \/ Interrupt \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ acted \in BOOLEAN /\ older \in BOOLEAN /\ lag \in 0..LagBound
  /\ fails \in BOOLEAN /\ owner \in {"us", "other", "none"}
  /\ phase \in {"create", "read", "wait", "done"}
  /\ polls \in 0..Budget
  /\ result \in {"none", "created", "failed"}
  /\ named \in {"none", "maybe-ours", "other"}

\* An activation this request made is never left untracked: it is recorded,
\* or named as possibly this request's (never as someone else's).
NeverUntracked ==
  (phase = "done" /\ owner = "us") => (result = "created" \/ named = "maybe-ours")
\* cdkd records only an activation this request made (by construction here;
\* see Limits).
AdoptOnlyOurs == result = "created" => owner = "us"
=============================================================================
