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
     src/deployment/rollback-executor/readopt-keep.ts
     src/deployment/stack-access-keys.ts
     src/provisioning/held-key-delete-guard.ts
     src/provisioning/providers/iam-user-group/user-delete.ts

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
                 stack scope, strips every key with it.  The user delete
                 strips only keys the operating stack records as its own and
                 does not hold (stack-access-keys.ts, user-delete.ts), and
                 refuses the delete otherwise; the owning stack's explicit
                 destroy takes the copy with the stack (`destroyed`).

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
   `O-user-prefix` witness). *)
EXTENDS FiniteSets

CONSTANTS OrphanHolds, OrphanFromStart, AllSegments, RefuseUnkeepable, RefuseUnrestorable,
          StartedKeeps, HoldCheck, StripRule

Readers == {"R1", "R2"}

VARIABLES orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          rotation, fwdFailed, landed, held

vars == <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          rotation, fwdFailed, landed, held>>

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
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed>>

\* A later deploy's cleanup of a kept rotated copy, a superseded entry.  A
\* credential reader's record holds only the mask, so only the hold keeps it.
NextDeploy ==
  /\ rotation
  /\ copy \in {"kept", "gone"}
  /\ ran = Readers
  /\ copy' = IF copy = "gone" THEN "dropped"
             ELSE IF HoldCheck /\ held # {} THEN "kept" ELSE "deleted"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>

\* A later deploy, or an edit outside cdkd, moves the reader off the copy.
MoveOff(r) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] = "copy"
  /\ on' = [on EXCEPT ![r] = "moved"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 rotation, fwdFailed, landed, held>>

\* The reader is deleted from AWS.
RemoveReader(r) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] # "gone"
  /\ on' = [on EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 rotation, fwdFailed, landed, held>>

\* An operation deletes the IAM user owning the kept copy.  `owner`: the owning
\* stack's deploy or rollback; `other`: another stack's; `none`: no stack scope.
\* Main strips every key; the rule strips only an own, unheld one.
UserCascade(op) ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ copy' = IF op = "ownerDestroy" THEN "destroyed"
             ELSE IF StripRule /\ (op # "owner" \/ held # {}) THEN "kept"
             ELSE IF op = "owner" THEN "deleted" ELSE "foreign"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>

\* The user deletes the kept key in IAM; no reader is moved.
DeleteInIam ==
  /\ rotation
  /\ copy = "kept"
  /\ ran = Readers
  /\ copy' = "gone"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 rotation, fwdFailed, landed, held>>

Done == ran = Readers /\ copy # "live" /\ UNCHANGED vars

Next == (\E r \in Readers : Revert(r) \/ MoveOff(r) \/ RemoveReader(r))
          \/ Remove \/ NextDeploy \/ DeleteInIam \/ Done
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

\* No reader `--orphan` left in AWS is on a copy the rollback deleted.
NoReaderOnDeletedCopy == copy = "deleted" => \A r \in orphaned : on[r] # "copy"

\* A reader whose failed update may hold the copy's credential is never left
\* on it deleted, keepable or not: the reversal refuses instead.
NoLandedReaderOnDeletedCopy == copy = "deleted" => \A r \in fwdFailed : on[r] # "copy"

\* cdkd never deletes a rotated copy it kept for its readers: only IAM does.
NoHeldCopyDeleted == copy \in {"deleted", "foreign"} => held = {}

\* No user delete strips a key its operating stack does not own.
NoForeignStrip == copy # "foreign"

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
