-------------------------- MODULE CdkdOrphanReader --------------------------
(* `cdkd rollback --orphan` over a copy its readers use (go-to-k/cdkd#8469, a
   recurrence of #7736).  The failed deploy made a copy (a resource it
   CREATED, or a replacement's new copy) and moved two readers onto it.  The
   rollback removes the copy at one step (a CREATE's delete, a reversal's
   delete of its new copy, a re-adopt) and reverts each reader at its own
   step, unless the user named it with `--orphan`: then the reader is left
   at the failed deploy's configuration, still on the copy, and no run of
   the command reverts it.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/plan/replay-order.ts
     src/deployment/rollback-executor/plan.ts
     src/deployment/rollback-executor/replay-scope.ts
     src/deployment/rollback-executor/replay-reverse-replacement.ts
     src/deployment/rollback-executor/replay-reverse-replacement/recreate.ts
     src/cli/commands/rollback/replay.ts
     src/deployment/rollback-executor/replay-single.ts
     src/deployment/rollback-executor/unrestorable-credential.ts
     src/deployment/rollback-executor/started-credential-readers.ts
     src/deployment/credential-reads.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/rollback-executor/credential-hold.ts
     src/deployment/deploy-engine/credential-held-superseded.ts
     src/deployment/held-copy-gone.ts
     src/provisioning/providers/iam-access-key-provider.ts
     src/provisioning/providers/iam-access-key/held-read.ts
     src/deployment/rollback-executor/readopt-keep.ts
     src/deployment/stack-access-keys.ts
     src/provisioning/held-key-delete-guard.ts
     src/provisioning/providers/iam-user-group/user-delete.ts
     src/deployment/credential-rotation-marks.ts
     src/state/kept-access-keys.ts
     src/deployment/unsettled-key-holds.ts
     src/deployment/deploy-engine/deploy-flow/journal-at-start.ts
     src/deployment/access-key-records.ts

   Code map:
     Revert(r)   a reader's step (replay-single.ts arms).  Not orphaned: its
                 revert moves it off the copy, or fails and leaves it there
                 (`revertFails`, a failed reader: #7736 keeps the copy for
                 the re-run).  Orphaned: `replayOrphanFlag`, nothing sent.
     Remove      the copy's step: `newCopyReaders` (replay-completed.ts) is
                 read by `replayDelete` (replay-orphan-delete.ts), the
                 re-adopt (replay-revert.ts), the one-step reversal
                 (finish.ts) and the split reversal's deferred delete
                 (`usedByFailedRevert`).  It waits for every reader that is
                 not orphaned (replay-order.ts: a delete runs after each op
                 whose current record reaches the copy moved off it; an
                 orphan step has no such role, so no edge), and keeps the
                 copy while a failed reader still uses it, or (OrphanHolds)
                 an orphaned reader does.
     OrphanFromStart  the orphaned readers are counted from the replay's
                 first step (`orphanedReaderRefs`, read before any step
                 runs), not only once their own step ran: the copy's step
                 may come first.
     RefuseUnkeepable  a copy that cannot be kept (`keepable` FALSE: a
                 reversal deleting its new copy before the re-create, or a
                 new copy no superseded record can hold) is never deleted
                 under an orphaned reader: the reversal refuses
                 (`refuseRemovingOrphanReadersCopy`, replay-scope.ts).
     AllSegments  `cdkd rollback` replays journal segments newest-first; a
                 reader may be in a NEWER segment than the copy (`newer`:
                 its step already ran).  The CLI reads every segment's
                 orphaned readers before the first replay (`orphanReaders`,
                 plan.ts, passed as `orphanedReaders`), not only the
                 replayed segment's.

     RefuseUnrestorable  (go-to-k/cdkd#8832) a reader whose value the copy
                 minted (`credential`: a NoEcho attribute such as an access
                 key's secret, held in state only as `***`) cannot be put back
                 by its revert: the readback returns the copy's value and the
                 old one was never stored.  Its revert is refused as a failure
                 (`unrestorableCredentialProducers`, replay-single.ts), so the
                 copy's step sees it as a holder.  Without it the revert
                 reports success (or the classifier reads `***` = `***` as done)
                 while AWS still holds the copy's value.

     StartedKeeps  (go-to-k/cdkd#8841) the copy is a rotated access key.
                 Every reader whose op in the failed deploy started after the
                 copy existed (`started`: completed, or failed whatever AWS
                 applied, `landed`) may hold its secret, which no read can
                 rule out.  The copy's step counts each a holder
                 (`startedCredentialReaders`, from the rotation op's
                 `readerStarted` mark), whatever its revert does.
     HoldCheck   (go-to-k/cdkd#8841) the kept copy is a superseded entry a
                 later deploy's cleanup would delete (`NextDeploy`).  It
                 carries `heldForCredentialReaders`, so no cleanup sends its
                 delete; a reader moving off it or going away (`MoveOff`,
                 `RemoveReader`) releases nothing.  Only the key deleted in
                 IAM (`DeleteInIam`) drops the entry, sending nothing
                 (`credentialHeldCopies`, held-copy-gone.ts).
     StripRule   (go-to-k/cdkd#8841, #8902) a delete of the IAM user owning
                 the kept copy (`UserCascade`), by the owning stack's deploy
                 or rollback, another stack's operation, or a run with no
                 stack scope, strips every key with it.  As CloudFormation's
                 handler, the user delete strips the user's keys, except one a
                 cdkd state records: the kept copy is recorded, so it refuses
                 (user-delete.ts, access-key-records.ts).  The owning stack's explicit destroy
                 deletes the copy as a key first, then the user
                 (`destroyed`; stack-access-keys.ts).
     FailStop    (go-to-k/cdkd#8841) the rollback's state save carrying the
                 hold can fail with its retries (`HoldSaveFails`), leaving the
                 hold only in the journal's rotation op (`readerStarted`,
                 `heldRotationKey`, credential-rotation-marks.ts).  The stack is
                 then unsettled: its deploy, destroy, export and a parent's
                 removal of it refuse at their start (`refuseUnsettledKeyHolds`,
                 unsettled-key-holds.ts), so no owner action runs until
                 `cdkd rollback` saves the hold into state (`Rollback`).  Only a
                 rollback's decision sets `holdIn`: every rollback driver marks
                 the rotation op `rotationHoldDecided` before the save that holds
                 its new key (`rotationHoldMarker`, rotation-hold-marks.ts), so a
                 `--no-rollback` or interrupted deploy's rotation, or one a
                 rollback left current, stops nothing.  Another stack's user delete
                 counts the journal's op as a record either way
                 (`journalKeyRows`, kept-access-keys.ts; access-key-records.ts).

   `OrphanHolds = FALSE` is main before #8469 (the `O-prefix` witness);
   `OrphanFromStart = FALSE` counts an orphan only after its step ran (the
   `O-ran-prefix` witness: the order lets the copy's step run first);
   `AllSegments = FALSE` reads only the replayed segment (the `O-seg-prefix`
   witness) and `RefuseUnkeepable = FALSE` deletes an unkeepable copy (the
   `O-keep-prefix` witness), both found in review.  `RefuseUnrestorable =
   FALSE` is main before #8832 (the `O-cred-prefix` witness, with `StartedKeeps =
   FALSE`, which also holds a credential reader), `StartedKeeps =
   FALSE` main before #8841 (the `O-landed-prefix` witness), and `HoldCheck =
   FALSE` lets the next deploy delete a kept copy its readers still hold (the
   `O-held-prefix` witness), and `StripRule = FALSE` (main) lets any delete of
   the owning user strip the kept copy, another stack's included (the
   `O-user-prefix` witness).  `IdentityCheck = FALSE` drops a kept key on a
   listing miss of whatever user now holds its recorded name (the `O-reuse-prefix`
   witness).  The rollback's re-create of an old key whose state save failed:
   `LeftoverCheck = FALSE` lets a re-run create another key beside the unsaved one
   (the `O-third-prefix` witness), and `DeleteLeftover = TRUE` deletes every
   unrecorded newer key first, another process's included (the
   `O-unattributed-prefix` witness).  `BoundCapture = FALSE` records the UserId of
   whatever user holds the key's name, its listing unseen, so a later listing miss
   on that user drops a live key (the `O-unbound-prefix` witness).  `FailStop =
   FALSE` lets the owner's next deploy run over a hold only the journal records, and
   it deletes the copy (the `O-journalhold-prefix` witness). *)
EXTENDS FiniteSets, Naturals

CONSTANTS OrphanHolds, OrphanFromStart, AllSegments, RefuseUnkeepable, RefuseUnrestorable,
          StartedKeeps, HoldCheck, StripRule, IdentityCheck, LeftoverCheck, DeleteLeftover,
          BoundCapture, FailStop

Readers == {"R1", "R2"}

VARIABLES orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          rotation, fwdFailed, landed, held,
          reused, iamDeleted, made, madeRecorded, foreign, recreate, boundTo, holdIn

\* The kept key's identity (`reused`: its recorded user name now names a newer user)
\* and the rollback's re-create of an old key (`made`: keys it created in IAM).
\* `boundTo`: whose UserId the record holds as the key's owner.
keyVars == <<reused, iamDeleted, made, madeRecorded, foreign, recreate, boundTo>>

vars == <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          rotation, fwdFailed, landed, held, keyVars, holdIn>>

\* Where a kept rotated copy's hold is recorded: `saving` until the rollback's save
\* lands (`state`) or fails (`journal`).  An owner action over a `journal` hold reads
\* the state, which lacks it; under FailStop none starts.
OwnerMayAct == holdIn # "saving" /\ ~(FailStop /\ holdIn = "journal")

Init ==
  \* The copy is a rotated access key: every reader reads its secret.
  /\ rotation \in BOOLEAN
  \* Readers whose forward update failed: no completed op, so no step here.
  /\ fwdFailed \in IF rotation THEN SUBSET Readers ELSE {{}}
  \* Of those, the updates AWS applied before the call failed.
  /\ landed \in SUBSET fwdFailed
  /\ orphaned \in SUBSET (Readers \ fwdFailed)
  /\ revertFails \in SUBSET (Readers \ fwdFailed)
  \* Readers holding a value the copy minted, recorded only as the mask.
  /\ credential = IF rotation THEN Readers \ fwdFailed ELSE {}
  \* Readers whose op is in a newer segment, replayed (as orphans) first.
  /\ newer \in SUBSET orphaned
  /\ keepable \in BOOLEAN
  /\ ran = newer \cup fwdFailed
  \* The reverts the replay recorded as failed.
  /\ failed = {}
  /\ on = [r \in Readers |-> IF r \in fwdFailed \ landed THEN "old" ELSE "copy"]
  /\ copy = "live"
  /\ held = {}
  /\ reused = FALSE
  /\ iamDeleted = FALSE
  /\ made = 0
  /\ madeRecorded = FALSE
  \* Another process's key on the user, created after the reverted deploy.
  /\ foreign \in {"none", "live"}
  /\ recreate = "ready"
  /\ boundTo = "none"
  /\ holdIn = "none"

\* A reader's step.  An orphaned reader stays on the copy; a reverted one
\* moves to its old configuration unless its revert fails, or it holds the
\* copy's minted value, which no revert can take back.
Revert(r) ==
  /\ r \notin ran
  /\ ran' = ran \cup {r}
  /\ on' = [on EXCEPT ![r] =
              IF r \in orphaned \/ r \in revertFails \/ r \in credential
              THEN "copy" ELSE "old"]
  /\ failed' = IF r \notin orphaned
                   /\ (r \in revertFails \/ (RefuseUnrestorable /\ r \in credential))
                THEN failed \cup {r} ELSE failed
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<keyVars, holdIn>>

\* Each reader whose op of the failed deploy started after the rotation.
Started == IF rotation THEN Readers ELSE {}

\* The readers the copy's step sees as still using it: a failed revert, an
\* orphaned reader, or (a rotation) any reader whose op started.
Holders ==
  {r \in Readers :
     \/ r \in failed
     \/ (on[r] = "copy" /\ OrphanHolds /\ r \in orphaned /\ (OrphanFromStart \/ r \in ran)
         /\ (AllSegments \/ r \notin newer))
     \/ (StartedKeeps /\ r \in Started)}

Remove ==
  /\ copy = "live"
  /\ \A r \in Readers \ orphaned : r \in ran
  /\ copy' = IF Holders = {} THEN "deleted"
             ELSE IF keepable THEN "kept"
             ELSE IF RefuseUnkeepable /\ Holders \cap (orphaned \cup Started) # {} THEN "refused"
             \* An arm that cannot keep the copy deletes it under a failed
             \* reader: outside #8469 (the PR body's "Not changed").
             ELSE "deleted"
  /\ held' = IF copy' = "kept" /\ rotation THEN Holders ELSE held
  /\ holdIn' = IF copy' = "kept" /\ rotation THEN "saving" ELSE holdIn
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed>>
  /\ UNCHANGED keyVars

\* The rollback's state save carrying the hold lands, or fails with its retries.
SaveHold ==
  /\ holdIn = "saving"
  /\ holdIn' = "state"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED keyVars

HoldSaveFails ==
  /\ holdIn = "saving"
  /\ holdIn' = "journal"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED keyVars

\* `cdkd rollback` replays the journal: it keeps the copy again and saves the hold.
Rollback ==
  /\ holdIn = "journal"
  /\ holdIn' = "state"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED keyVars

\* A later deploy's cleanup of a kept rotated copy, a superseded entry.  A
\* credential reader's record holds only the mask, so only the hold keeps it.
NextDeploy ==
  /\ rotation
  /\ copy \in {"kept", "gone"}
  /\ ran = Readers
  /\ OwnerMayAct
  \* A listing miss on a newer user holding the name proves nothing: unknown, kept.
  /\ copy' = IF copy = "gone" THEN (IF IdentityCheck /\ reused THEN "gone" ELSE "dropped")
             ELSE IF ~IdentityCheck /\ reused THEN "dropped"
             \* The bound user's listing lacks a key it never held.
             ELSE IF boundTo = "reuser" THEN "dropped"
             ELSE IF HoldCheck /\ held # {} /\ holdIn # "journal" THEN "kept" ELSE "deleted"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<keyVars, holdIn>>

\* A later deploy, or an edit outside cdkd, moves the reader off the copy.
MoveOff(r) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] = "copy"
  /\ on' = [on EXCEPT ![r] = "moved"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<keyVars, holdIn>>

\* The reader is deleted from AWS.
RemoveReader(r) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] # "gone"
  /\ on' = [on EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<keyVars, holdIn>>

\* An operation deletes the IAM user owning the kept copy.  `owner`: the owning
\* stack's deploy or rollback; `other`: another stack's; `none`: no stack scope.
\* Main strips every key; under the rule a recorded key (the kept copy) refuses the user delete.
UserCascade(op) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ holdIn # "saving"
  /\ op \in {"owner", "ownerDestroy"} => OwnerMayAct
  /\ copy' = IF op = "ownerDestroy" THEN "destroyed"
             ELSE IF StripRule THEN "kept"
             ELSE IF op = "owner" THEN "deleted" ELSE "foreign"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<keyVars, holdIn>>

\* The user deletes the kept key in IAM; no reader is moved.
DeleteInIam ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ copy' = "gone"
  /\ iamDeleted' = TRUE
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<reused, made, madeRecorded, foreign, recreate, boundTo, holdIn>>

\* The owning user is renamed (the key lives on) and a new user takes the old name.
ReuseName ==
  /\ rotation
  /\ copy \in {"kept", "gone"}
  /\ ~reused
  /\ reused' = TRUE
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<iamDeleted, made, madeRecorded, foreign, recreate, boundTo, holdIn>>

\* A deploy's start read records the owner's UserId once; bound, only a user whose
\* listing holds the key.
Capture ==
  /\ rotation
  /\ copy = "kept"
  /\ boundTo = "none"
  /\ boundTo' = IF ~reused THEN "owner" ELSE IF BoundCapture THEN "none" ELSE "reuser"
  /\ boundTo' # "none"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                 rotation, fwdFailed, landed, held>>
  /\ UNCHANGED <<reused, iamDeleted, made, madeRecorded, foreign, recreate, holdIn>>

ReplayVars == <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
                rotation, fwdFailed, landed, held, reused, iamDeleted, holdIn>>

\* A rollback attempt re-creates the old key.  An unrecorded key newer than the
\* reverted deploy (a failed save's, or another process's) refuses it under the rule.
ReCreate ==
  /\ recreate = "ready"
  /\ made < 2
  /\ LET leftover == made > 0 \/ foreign = "live" IN
       IF LeftoverCheck /\ leftover
       THEN /\ recreate' = "refused" /\ UNCHANGED <<made, foreign>>
       ELSE IF DeleteLeftover /\ leftover
       THEN /\ made' = 1 /\ recreate' = "created"
            /\ foreign' = IF foreign = "live" THEN "deleted" ELSE foreign
       ELSE /\ made' = made + 1 /\ recreate' = "created" /\ UNCHANGED foreign
  /\ UNCHANGED <<madeRecorded, boundTo>>
  /\ UNCHANGED ReplayVars

\* The state save after the re-create lands, or fails and the rollback runs again.
SaveRecreate ==
  /\ recreate = "created"
  /\ \/ (madeRecorded' = TRUE /\ recreate' = "done")
     \/ (recreate' = "ready" /\ UNCHANGED madeRecorded)
  /\ UNCHANGED <<made, foreign, boundTo>>
  /\ UNCHANGED ReplayVars

Done == ran = Readers /\ copy # "live" /\ UNCHANGED vars

Next == (\E r \in Readers : Revert(r) \/ MoveOff(r) \/ RemoveReader(r))
          \/ Remove \/ SaveHold \/ HoldSaveFails \/ Rollback \/ NextDeploy \/ DeleteInIam \/ ReuseName \/ Capture \/ ReCreate \/ SaveRecreate \/ Done
          \/ (\E op \in {"owner", "other", "none", "ownerDestroy"} : UserCascade(op))

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ orphaned \subseteq Readers /\ revertFails \subseteq Readers
  /\ credential \subseteq Readers /\ failed \subseteq Readers
  /\ newer \subseteq orphaned /\ ran \subseteq Readers
  /\ rotation \in BOOLEAN /\ landed \subseteq fwdFailed
  /\ on \in [Readers -> {"copy", "old", "moved", "gone"}]
  /\ copy \in {"live", "deleted", "kept", "refused", "gone", "dropped", "destroyed", "foreign"}
  /\ held \subseteq Readers
  /\ reused \in BOOLEAN /\ iamDeleted \in BOOLEAN /\ made \in 0..2
  /\ madeRecorded \in BOOLEAN /\ foreign \in {"none", "live", "deleted"}
  /\ recreate \in {"ready", "created", "done", "refused"}
  /\ boundTo \in {"none", "owner", "reuser"}
  /\ holdIn \in {"none", "saving", "state", "journal"}

\* No reader `--orphan` left in AWS is on a copy the rollback deleted.
NoReaderOnDeletedCopy == copy = "deleted" => \A r \in orphaned : on[r] # "copy"

\* A reader whose failed update may hold the copy's credential is never left
\* on it deleted, keepable or not: the reversal refuses instead.
NoLandedReaderOnDeletedCopy == copy = "deleted" => \A r \in fwdFailed : on[r] # "copy"

\* cdkd never deletes a rotated copy it kept for its readers: only IAM does.
NoHeldCopyDeleted == copy \in {"deleted", "foreign"} => held = {}

\* No user delete strips a key its operating stack does not own.
NoForeignStrip == copy # "foreign"

\* A kept key's record is dropped only once the key itself is deleted in IAM.
NoLiveKeyDropped == copy = "dropped" => iamDeleted

\* A rollback never leaves a second key of its own beside one it failed to record.
NoSecondUnrecordedKey == made <= 1

\* A rollback never deletes a key it cannot attribute to itself.
NoForeignDelete == foreign # "deleted"

\* Where the copy can be kept, no reader at all (a failed one too, #7736) is
\* left on it deleted.
NoReaderOnDeletedKeepable ==
  (copy = "deleted" /\ keepable) => \A r \in Readers : on[r] # "copy"

\* The guard never keeps a copy nothing uses (no false keep): once every
\* reader moved off it, it is deleted, unless a reader of a rotation started
\* (kept fail-closed).  A reader moved off or gone since keeps it until the
\* user deletes the key in IAM.
NoNeedlessKeep ==
  (copy \in {"kept", "refused"} /\ ran = Readers) =>
    \E r \in Readers : on[r] \in {"copy", "moved", "gone"} \/ (StartedKeeps /\ r \in Started)
=============================================================================
