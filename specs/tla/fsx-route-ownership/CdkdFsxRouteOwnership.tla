----------------------- MODULE CdkdFsxRouteOwnership -----------------------
(* #9925. One SDK ONTAP or OpenZFS file system, one unrelated association.
   The old declaration A is omitted, then a request for B can be interrupted
   before or after AWS applies it. A retry reads after the operation settles.
   A legacy observation alone cannot distinguish A from an outside route.
   Cited files:
     src/deployment/rollback-executor/revert-write-marks.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/provisioning/fsx-route-tables.ts
     src/provisioning/providers/fsx-filesystem/variant-diff.ts
     src/deployment/rollback-executor/restored-observed-context.ts
*)
EXTENDS Integers
CONSTANT Mode
VARIABLES phase, live, managed, known, target, capacity
vars == <<phase, live, managed, known, target, capacity>>
External == {"X"}
A == {"A"}
B == {"B"}

Declare ==
  /\ capacity = 256
  /\ phase = "declare" /\ live = A \cup External
  /\ managed = A /\ known \in BOOLEAN
  /\ target \in {{}, A, B}

(* On creation without a declaration AWS selects the VPC default.
   With capture disabled the first observation follows a sibling write. *)
CreateWithDefault ==
  /\ phase = "unobserved" /\ known = TRUE /\ live = External
  /\ managed = {} /\ target = {} /\ capacity = 256

CaptureDefault ==
  /\ phase = "unobserved" /\ phase' = "captured"
  /\ capacity' = 512
  /\ target' = IF Mode = "emptyBaseline" THEN managed ELSE live
  /\ UNCHANGED <<known, managed, live>>

(* An explicit list already gives a first baseline. A later acceptance
   during an interrupted maintenance edit must survive the rollback. *)
UncapturedList ==
  /\ phase = "declared" /\ known = TRUE /\ managed \in {{}, A}
  /\ live = managed \cup External /\ target = managed /\ capacity = 256

CaptureList ==
  /\ phase = "declared" /\ phase' = "observed"
  /\ target' = IF Mode = "absorb" THEN live ELSE managed
  /\ UNCHANGED <<known, managed, live, capacity>>

AcceptChange ==
  /\ phase = "observed" /\ phase' = "accepted"
  /\ capacity' = 512 /\ live' \in {live, External} /\ target' = live'
  /\ UNCHANGED <<known, managed>>

InterruptMaintenance ==
  /\ phase = "accepted" /\ phase' = "pendingMaintenance"
  /\ UNCHANGED <<known, target, live, managed, capacity>>

UndoMaintenance ==
  /\ phase \in {"accepted", "pendingMaintenance"} /\ phase' = "undone"
  /\ capacity' = 256
  /\ target' = CASE Mode = "discard" -> managed
                  [] Mode = "pendingBaseline" /\ phase = "pendingMaintenance" -> managed
                  [] Mode = "restoreAccepted" -> target \cup managed
                  [] Mode = "retryRemoval" /\ phase = "pendingMaintenance" -> target \cup managed
                  [] OTHER -> target
  /\ UNCHANGED <<known, managed, live>>

Init == UncapturedList \/ CreateWithDefault \/ Declare

Omit ==
  /\ phase = "declare" /\ phase' = "omit"
  /\ live' = IF Mode = "remove" THEN live \ A ELSE live
  /\ managed' = IF known THEN A ELSE {}
  /\ UNCHANGED <<known, target>>

Edit ==
  /\ phase = "omit"
  /\ IF ~known /\ Mode # "guess" THEN
        phase' = "blocked" /\ UNCHANGED live
     ELSE
        /\ phase' = "interrupted"
        /\ live' \in {live, (live \ (IF known THEN managed ELSE live)) \cup B}
  /\ UNCHANGED <<known, managed, target>>

Settle ==
  /\ phase = "interrupted"
  /\ phase' = "settled"
  /\ managed' = CASE Mode = "snapshot" -> live
                   [] Mode = "stale" -> managed
                   [] OTHER -> live \cap (managed \cup B)
  /\ UNCHANGED <<known, live, target>>

Finish ==
  /\ phase = "settled"
  /\ phase' \in {"retry", "rollback"}
  /\ live' = (live \ managed) \cup (IF phase' = "rollback" THEN (IF Mode = "forget" THEN {} ELSE A) ELSE target)
  /\ UNCHANGED <<known, managed, target>>

NewerUpdate ==
  /\ phase = "settled" /\ managed = B /\ live = B \cup External
  /\ phase' = "newer" /\ live' = {"C"} \cup External
  /\ UNCHANGED <<known, managed, target>>

PopRestored ==
  /\ phase = "newer"
  /\ phase' = "restored" /\ live' = B \cup External
  /\ UNCHANGED <<known, managed, target>>

InterruptRevert ==
  /\ phase \in {"settled", "restored"} /\ managed = B
  /\ phase' = IF phase = "restored" THEN "afterPop" ELSE "reverting"
  /\ live' \in {live, A \cup External}
  /\ UNCHANGED <<known, managed, target>>

RetryFailure ==
  /\ phase = "afterPop" /\ phase' = "failedAgain"
  /\ live' \in {live, {"D"} \cup External}
  /\ managed' = IF Mode = "missAccepted" THEN managed ELSE managed \cup {"D"}
  /\ UNCHANGED <<known, target>>

ResumeDeploy ==
  /\ phase \in {"reverting", "afterPop", "failedAgain"}
  /\ phase' = IF phase = "afterPop" /\ Mode = "readAsDeclared" THEN "blocked" ELSE "settled"
  /\ managed' = CASE Mode = "lostRevert" -> managed
                  [] Mode = "lostProof" /\ phase = "afterPop" -> live \cap managed
                  [] Mode = "lostRetry" /\ phase = "failedAgain" -> live \cap managed
                  [] OTHER -> live \cap (managed \cup A)
  /\ UNCHANGED <<known, live, target>>

RollbackRetry ==
  /\ phase \in {"afterPop", "failedAgain"} /\ phase' = "undoRetry"
  /\ live' = (live \ (IF Mode = "missCandidate" THEN managed ELSE managed \cup A)) \cup B
  /\ UNCHANGED <<known, managed, target>>

LateApplication ==
  /\ phase = "failedAgain" /\ live = B \cup External
  /\ phase' = "undoRetry"
  /\ LET applied == 512
         compared == IF Mode = "staleSibling" THEN capacity ELSE applied
     IN capacity' = IF compared = 256 THEN applied ELSE 256
  /\ live' = IF Mode = "staleUndo" THEN {"D"} \cup External
             ELSE (({"D"} \cup External) \ managed) \cup B
  /\ UNCHANGED <<known, managed, target>>

(* A refused change establishes no ownership, even if B appears before recovery. *)
Refused ==
  /\ phase = "omit" /\ known
  /\ phase' = "refused"
  /\ live' = IF Mode = "claimRefused" THEN live ELSE live \cup B
  /\ UNCHANGED <<known, managed, target>>

(* Adopting exactly the live list cannot change any route. Combining it
   with an addition lets a tag retry mistake that addition for an old ID. *)
Adopt ==
  /\ phase = "omit" /\ ~known
  /\ phase' = "adopted" /\ capacity' = 512
  /\ managed' = live /\ live' = IF Mode = "reAdopt" THEN live \cup B ELSE live
  /\ UNCHANGED <<known, target>>
UndoAdoption ==
  /\ phase = "adopted" /\ phase' = "unadopted"
  /\ capacity' = IF Mode = "loseAdoption" THEN capacity ELSE 256
  /\ UNCHANGED live
  /\ UNCHANGED <<known, managed, target>>

(* The state now declares B. Only the journal still remembers A. *)
Replay ==
  /\ phase = "settled" /\ managed = B
  /\ phase' \in {"masked", "older"}
  /\ live' = CASE phase' = "masked" /\ Mode = "trustMasked" -> live \ External
                [] phase' = "older" /\ Mode = "oldJournal" -> live \ B
                [] OTHER -> live
  /\ UNCHANGED <<known, managed, target>>

TagFailure ==
  /\ phase = "omit" /\ known /\ phase' = "tags"
  /\ capacity' = IF Mode = "tagOnly" THEN capacity ELSE 512
  /\ UNCHANGED <<live, known, target, managed>>

LaggingRead ==
  /\ phase = "interrupted" /\ known /\ live = B \cup External
  /\ phase' = "retry" /\ target = A
  /\ live' = IF Mode = "earlyRetry" THEN live ELSE target \cup External
  /\ UNCHANGED <<known, target, managed, capacity>>

(* A read accepted after an interrupted write can include B. Reversing
   that write or resending A removes B. Only X is outside the delta. *)
AcceptAttempt ==
  /\ phase = "interrupted" /\ known /\ live = B \cup External
  /\ phase' = "acceptedAttempt" /\ target' = live
  /\ UNCHANGED <<managed, known, live, capacity>>

UndoAttempt ==
  /\ phase = "acceptedAttempt" /\ phase' \in {"undoAttempt", "resendA"}
  /\ live' = A \cup External
  /\ target' = IF Mode = "acceptAttempt" THEN target ELSE (target \ B) \cup A
  /\ UNCHANGED <<managed, known, capacity>>

(* A refresh after an interrupted revert observes A, or the cleared list.
   Its target did not include B, so the read cannot prove acceptance of B's removal. *)
RefreshRevert ==
  /\ phase = "reverting" /\ live = A \cup External
  /\ phase' = "refreshed" /\ live' \in {live, External}
  /\ target' = B /\ UNCHANGED <<managed, known, capacity>>

RedeployB ==
  /\ phase = "refreshed" /\ phase' = "resumed"
  /\ live' = IF Mode = "readAsAccepted" THEN External ELSE B \cup External
  /\ UNCHANGED <<managed, target, known, capacity>>

ConfirmMaintenance ==
  /\ phase = "undone" /\ phase' = "confirmed"
  /\ capacity' = IF Mode = "confirmDeclared" /\ ~(managed \subseteq live) THEN 512 ELSE 256
  /\ UNCHANGED <<live, managed, target, known>>

(* A second route is added after accepting the removal of A. The pending
   write may be retried or reverted, neither should associate A again. *)
AddAfterAcceptance ==
  /\ phase = "accepted" /\ managed = A /\ live = External
  /\ phase' = "adding" /\ target' = A \cup B /\ live' = live \cup B
  /\ managed' = IF Mode = "forgetAbsent" THEN B ELSE A \cup B
  /\ UNCHANGED <<known, capacity>>

RecoverAddition ==
  /\ phase = "adding" /\ phase' = "recovered"
  /\ target' \in {A, A \cup B}
  /\ live' = (target' \ (managed \ live)) \cup External
  /\ UNCHANGED <<known, managed, capacity>>

(* An external edit changed throughput before a route-only update. *)
RouteOnly ==
  /\ phase = "declare" /\ known /\ target = B
  /\ phase' = "routeOnly" /\ capacity' = 512
  /\ live' \in {live, B \cup External}
  /\ UNCHANGED <<known, managed, target>>

UndoOrRetry ==
  /\ phase = "routeOnly" /\ phase' = "routeDone"
  /\ target' \in {managed, target} /\ live' = target' \cup External
  /\ capacity' = IF Mode = "overwriteSibling" THEN 256 ELSE capacity
  /\ UNCHANGED <<known, managed>>

ForwardAbsence == phase = "recovered" => live = (target \ A) \cup External
OnlySent == phase = "routeDone" => capacity = 512

(* Rejection leaves the pre-request decision intact even if the attempted
   list dropped A. Neither a retry of A nor rollback may add it. *)
RefuseAfterAcceptance ==
  /\ phase = "accepted" /\ managed = A /\ live = External
  /\ phase' = "denied" /\ target' \in {{}, B, A \cup B}
  /\ managed' = IF Mode = "keepCommon" THEN managed \cap target' ELSE managed
  /\ UNCHANGED <<live, known, capacity>>

UndoDenied ==
  /\ phase = "denied" /\ phase' = "restoredDenied" /\ target' = A
  /\ live' = live \cup (target' \ managed)
  /\ capacity' = IF Mode = "reverseDenied" THEN 256 ELSE capacity
  /\ UNCHANGED <<managed, known>>

DeniedPreserves == phase = "restoredDenied" => (live = External /\ capacity = 512)

(* A stale read after a successful throughput update and a pre-v20
   interrupted rollback both leave a key with no member-level evidence. *)
UnknownWrite ==
  /\ phase = "declare" /\ known /\ target = A
  /\ phase' \in {"late", "oldRevert"}
  /\ UNCHANGED <<known, managed, target, capacity, live>>

RepairUnknown ==
  /\ phase \in {"late", "oldRevert"} /\ phase' = "caughtUp"
  /\ capacity' = IF Mode = "assumeRouteOnly" THEN capacity ELSE 512
  /\ UNCHANGED <<known, managed, target, live>>

UnknownResends == phase = "caughtUp" => capacity = 512

Next == UnknownWrite \/ RepairUnknown \/ RefuseAfterAcceptance \/ UndoDenied \/ AddAfterAcceptance \/ RecoverAddition \/ RouteOnly \/ UndoOrRetry \/ RefreshRevert \/ RedeployB \/ ConfirmMaintenance \/ AcceptAttempt \/ UndoAttempt \/ InterruptMaintenance \/ CaptureList \/ AcceptChange \/ UndoMaintenance \/ CaptureDefault \/ TagFailure \/ LaggingRead \/ Adopt \/ UndoAdoption \/ (UNCHANGED capacity /\ (Refused \/ Replay)) \/ LateApplication \/ (UNCHANGED capacity /\ (RollbackRetry \/ Omit \/ Edit \/ Settle \/ Finish \/ NewerUpdate \/ PopRestored \/ InterruptRevert \/ RetryFailure \/ ResumeDeploy))
Spec == Init /\ [][Next]_vars
RefreshedRetry == phase = "resumed" => live = B \cup External
AcceptanceSettles == phase = "confirmed" => capacity = 256
AttemptReconciled == phase \in {"undoAttempt", "resendA"} => (target = live /\ live = A \cup External)
DeclaredBaseline == phase = "observed" => target = managed
AcceptedSurvives == phase = "undone" => (target = live /\ capacity = 256)
DefaultCaptured == phase = "captured" => (target = live /\ managed = {})
OmissionKeepsRoutes == phase = "omit" => live = A \cup External
UnrelatedSurvives == External \subseteq live
RetryConverges == phase = "retry" => live = target \cup External
RollbackRestores == /\ (phase = "rollback" => live = A \cup External)
                    /\ (phase = "undoRetry" => live = B \cup External /\ capacity = 256)
UnknownBlocks == ~known => phase \in {"declare", "omit", "blocked", "adopted", "unadopted"}
(* After rollback an unrelated window edit must settle. Multi-AZ OpenZFS
   can omit zero retention (-1 denotes an absent value) from the read, including on older records. *)
RetentionMatches(wanted, reported) ==
  wanted = reported \/ (Mode # "rawRead" /\ wanted = 0 /\ reported = -1)
SiblingSettles == phase = "rollback" =>
  /\ RetentionMatches(0, -1)
  /\ ~RetentionMatches(1, -1)
  /\ ~RetentionMatches(0, 1)
(* No template declared the default IP range in the live read after a pop.
   An explicit change to an immutable setting remains a separate refusal. *)
DefaultsAllowRetry == known => phase # "blocked"
RefusedSurvives == phase = "refused" => live = A \cup B \cup External
AdoptionRestores == phase = "unadopted" => live = A \cup External /\ capacity = 256
MaskedBlocks == phase = "masked" => live = B \cup External
JournalProtected == phase = "older" => live = B \cup External
TagKeepsSibling == phase = "tags" => capacity = 512
=============================================================================
