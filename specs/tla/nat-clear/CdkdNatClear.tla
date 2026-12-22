---------------------------- MODULE CdkdNatClear ----------------------------
(* Drift revert clears the SecondaryPrivateIpAddresses of an
   AWS::EC2::NatGateway with an empty list (#8336). UpdateResource can return
   SUCCESS with the old addresses even though GetResource soon shows zero.
   The old check surfaced cc-silent-noop on that stale model.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/update.ts
     src/provisioning/cloud-control/nat-clear.ts

   Code map:
     Init       update.ts#applyUpdateInIdLogScope enters verification after one clear. Tick 0
                is the model at SUCCESS.
     ReadAgain  nat-clear.ts#confirmNatClear waits 5 seconds, then makes one GetResource
                call. An interruption or an unreadable response ends polling.
     Finish     nat-clear.ts#confirmNatClear stops on a clear read, an unknown read, an
                interruption, or exhaustion. update.ts#applyUpdateInIdLogScope requires a clear read
                to confirm the update. Failure is non-retryable, even if
                the logical ID matches a retry pattern.

   visibleAt is the first tick with a readable observation of the clear,
   from 0 (already visible at SUCCESS) through 4 (still stale at the last
   reread). The first read failure can occur at any reread or never occur.
   The model begins with a readable SUCCESS model and abstracts a missing or
   unreadable reread as unknown. Journal and lock behavior are outside scope. *)
EXTENDS Naturals

CONSTANT Retries

VARIABLES visibleAt, faultAt, fault, tick, observation, result

vars == <<visibleAt, faultAt, fault, tick, observation, result>>

MaxRereads == 3
ReadAt(t) == IF t >= visibleAt THEN "clear" ELSE "stale"

Init ==
  /\ visibleAt \in 0..(MaxRereads + 1)
  /\ \/ /\ faultAt = 0 /\ fault = "none"
     \/ /\ faultAt \in 1..MaxRereads /\ fault \in {"unknown", "interrupted"}
  /\ tick = 0 /\ observation = ReadAt(tick) /\ result = "pending"

ReadAgain ==
  /\ result = "pending" /\ observation = "stale" /\ tick < Retries
  /\ tick' = tick + 1
  /\ observation' = IF tick' = faultAt THEN fault ELSE ReadAt(tick')
  /\ UNCHANGED <<visibleAt, faultAt, fault, result>>

Finish ==
  /\ result = "pending" /\ (observation # "stale" \/ tick = Retries)
  /\ result' = IF observation = "clear" THEN "confirmed" ELSE "failed"
  /\ UNCHANGED <<visibleAt, faultAt, fault, tick, observation>>

Done == result # "pending" /\ UNCHANGED vars

Next == ReadAgain \/ Finish \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ visibleAt \in 0..(MaxRereads + 1) /\ faultAt \in 0..MaxRereads
  /\ fault \in {"none", "unknown", "interrupted"}
  /\ tick \in 0..Retries
  /\ observation \in {"stale", "clear", "unknown", "interrupted"}
  /\ result \in {"pending", "confirmed", "failed"}

ConfirmVisible ==
  /\ result # "pending"
  /\ visibleAt <= MaxRereads
  /\ (faultAt = 0 \/ faultAt > visibleAt)
  => result = "confirmed"

ConfirmedRead ==
  result = "confirmed" =>
    /\ observation = "clear"
    /\ tick >= visibleAt
    /\ (faultAt = 0 \/ tick < faultAt)
=============================================================================
