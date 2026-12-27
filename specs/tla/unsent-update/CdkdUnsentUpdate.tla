--------------------------- MODULE CdkdUnsentUpdate ---------------------------
(* A failed update and the `--revert-failed` after it, when the attempted
   properties never reached the recorded resource (go-to-k/cdkd#9195): the
   provider refused the update before any call, or they went to a replacement
   copy whose create failed, or the old copy's delete failed first.
   The provider sends only what differs between the previous side and the
   desired side, and refuses a change to a property it cannot update.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/deploy-engine/replacement/run-state.ts
     src/deployment/rollback-executor/replay-failed.ts
     src/deployment/deleted-outside-cdkd.ts

   Code map:
     WriteThenThrottle  an attempt that wrote part of the update and is sent
                        again by update-in-place.ts#updateInPlace.
     Refuse             the provider refuses. MarkUnsent (main): only a first
                        attempt is marked refused before applying, so the
                        journal carries no attempted properties; FirstOnly
                        (main) is the attempts guard.
     FailPartWay        an ordinary failure: the attempted properties are what
                        AWS may hold.
     Replace(d)         a replacement of a resource no attempt wrote:
                        run-state.ts#noteReplacementAttempt, then
                        run-state.ts#noteOldDeleteSent before the old copy's delete. `d`: the
                        create failed (`create`), the delete was refused
                        (`refused`, proven by
                        run-state.ts#noteOldDeleteFailed), it took settings off
                        the copy (`stripped`) or removed it (`gone`) and then
                        failed; neither is proven, so `deleteSent` stays.
     Revert             replay-failed.ts#replayFailedOperationsUnbound: the
                        previous side is the attempted properties, or the record
                        when the journal says they were never sent (MarkUnsent).
                        A copy AWS reports gone is created again when this
                        update sent its delete
                        (deleted-outside-cdkd.ts#removedByOwnUpdate). A live one
                        whose delete is unproven fails and stays journaled
                        (ProveDelete, main).

   A provider replacing delete-first inside its own update reports its delete
   (run-state.ts#noteProviderOldDelete): one that failed is Replace(d) above.
   Not modelled: a delete-first replacement whose delete succeeded
   (`oldDeletedBeforeCreate`, specs/tla/journal; a provider's own,
   specs/tla/in-update-replace), and a provider that refuses the revert of a
   part-way write. *)

CONSTANTS MarkUnsent, FirstOnly, ProveDelete

VARIABLES fixed, mode, exists, stripped, wrote, sent, deleteSent, phase, recFixed, ok

vars == <<fixed, mode, exists, stripped, wrote, sent, deleteSent, phase, recFixed, ok>>

Init ==
  /\ fixed = "old" /\ mode = "old" /\ exists = TRUE /\ stripped = FALSE
  /\ wrote = FALSE /\ sent = TRUE /\ deleteSent = FALSE
  /\ phase = "deploy" /\ recFixed = "old" /\ ok = TRUE

WriteThenThrottle ==
  /\ phase = "deploy" /\ ~wrote
  /\ mode' = "new" /\ wrote' = TRUE
  /\ UNCHANGED <<fixed, exists, stripped, sent, deleteSent, phase, recFixed, ok>>

\* `sent`: whether the journal says AWS may hold the attempted properties.
Refuse ==
  /\ phase = "deploy"
  /\ sent' = ~(MarkUnsent /\ (~wrote \/ ~FirstOnly))
  /\ phase' = "failed"
  /\ UNCHANGED <<fixed, mode, exists, stripped, wrote, deleteSent, recFixed, ok>>

FailPartWay ==
  /\ phase = "deploy"
  /\ mode' = "new" /\ wrote' = TRUE
  /\ phase' = "failed"
  /\ UNCHANGED <<fixed, exists, stripped, sent, deleteSent, recFixed, ok>>

Replace(d) ==
  /\ phase = "deploy" /\ ~wrote
  /\ sent' = ~MarkUnsent
  /\ deleteSent' = (d \in {"stripped", "gone"})
  /\ stripped' = (d = "stripped")
  /\ exists' = (d # "gone")
  /\ phase' = "failed"
  /\ UNCHANGED <<fixed, mode, wrote, recFixed, ok>>

Previous == IF sent THEN "new" ELSE "old"

\* Cognito keeps what it cannot change and reports the previous side as held.
KeepsPrevious ==
  /\ mode' = IF Previous = "new" THEN "old" ELSE mode
  /\ recFixed' = Previous /\ ok' = TRUE
  /\ UNCHANGED <<fixed, exists>>

\* EventBridge Scheduler refuses the change.
Refuses ==
  /\ ok' = (Previous = "old")
  /\ UNCHANGED <<fixed, mode, exists, recFixed>>

Recreate ==
  /\ exists' = deleteSent /\ mode' = "old" /\ fixed' = "old"
  /\ recFixed' = "old" /\ ok' = deleteSent

Revert ==
  /\ phase = "failed"
  /\ IF exists /\ deleteSent /\ ProveDelete THEN
       \* Reported as not reverted; the journal keeps the entry.
       /\ ok' = FALSE /\ UNCHANGED <<fixed, mode, exists, recFixed>>
     ELSE IF exists THEN
       \* A resource an attempt wrote is reverted by the send of what differs.
       IF wrote THEN /\ mode' = IF sent THEN "old" ELSE mode
                     /\ ok' = TRUE /\ UNCHANGED <<fixed, exists, recFixed>>
       ELSE KeepsPrevious \/ Refuses
     ELSE Recreate
  /\ phase' = "reverted"
  /\ UNCHANGED <<stripped, wrote, sent, deleteSent>>

Next ==
  \/ WriteThenThrottle \/ Refuse \/ FailPartWay \/ Revert
  \/ \E d \in {"create", "refused", "stripped", "gone"} : Replace(d)
Spec == Init /\ [][Next]_vars

\* The record never says the resource has a value that was never sent to it.
RecordTruthful == recFixed = "old"
\* The revert completes and AWS holds the pre-deploy values, unless our own delete may have changed
\* the live resource.
RevertRestores ==
  phase = "reverted" /\ ~(exists /\ deleteSent) => ok /\ exists /\ fixed = "old" /\ mode = "old"
\* A resource our delete stripped is never reported as reverted.
NeverSilent == phase = "reverted" /\ ok => ~stripped
===============================================================================
