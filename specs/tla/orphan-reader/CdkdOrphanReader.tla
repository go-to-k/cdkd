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
     src/deployment/rollback-executor/landed-credential-readers.ts
     src/deployment/rotated-credential-macs.ts
     src/deployment/credential-reads.ts
     src/deployment/credential-holder-read.ts
     src/deployment/rollback-executor/credential-hold.ts
     src/deployment/deploy-engine/credential-held-superseded.ts
     src/deployment/rollback-executor/readopt-keep.ts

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

     MacCheck    (go-to-k/cdkd#8841) a reader whose FORWARD update failed has
                 no step in the completed replay (`fwdFailed`), yet the
                 update may have landed (`landed`: AWS applied it, then the
                 call failed), leaving it on the copy's minted value.  The
                 copy's step MACs its live value against the MAC taken at the
                 copy's create (`landedCredentialReaders`) and counts it a
                 holder when equal, or when the read cannot tell
                 (`unreadable`: no position, no MAC, any AWS or KMS failure).
                 A copy no record can keep is refused, never deleted, under
                 such a holder (`refuseRemovingOrphanReadersCopy`).

     HoldCheck   (go-to-k/cdkd#8841) a kept copy is a superseded entry that a
                 later deploy's cleanup deletes (`NextDeploy`).  A record
                 holding its physical id keeps it, but a credential reader's
                 record holds only the mask.  The entry carries the holders
                 (`heldForCredentialReaders`, credential-hold.ts) and the
                 cleanup deletes it only once AWS reports each gone
                 (`RemoveReader`, `credentialHeldCopies`); a reader moved off
                 the copy (`MoveOff`: a later write, an edit outside cdkd)
                 releases nothing.  The copy deleted in IAM (`DeleteInIam`)
                 drops the entry, sending no delete.
     SaveDeferred  holders a deferred keep adds (`late`) are saved before
                 anything else runs (finish.ts `keep`), so the next deploy
                 reads them.
     JournaledReads  a completed reader whose record a later attempt replaced
                 (`relinked`) names the copy only in its journaled
                 `credentialReads`; its step settles without moving the
                 resource it wrote off the copy.  The copy's step waits for
                 it (replay-order.ts) and counts it a holder
                 (`readerReferences`, plan.ts).

   `OrphanHolds = FALSE` is main before #8469 (the `O-prefix` witness);
   `OrphanFromStart = FALSE` counts an orphan only after its step ran (the
   `O-ran-prefix` witness: the order lets the copy's step run first);
   `AllSegments = FALSE` reads only the replayed segment (the `O-seg-prefix`
   witness) and `RefuseUnkeepable = FALSE` deletes an unkeepable copy (the
   `O-keep-prefix` witness), both found in review.  `RefuseUnrestorable =
   FALSE` is main before #8832 (the `O-cred-prefix` witness), and `MacCheck =
   FALSE` main before #8841 (the `O-landed-prefix` witness); `HoldCheck =
   FALSE` lets the next deploy delete a kept copy its credential readers still
   hold (the `O-held-prefix` witness), `SaveDeferred = FALSE` saves only the
   first holders (the `O-save-prefix` witness), and `JournaledReads = FALSE`
   reads a completed reader's link from its records only (the
   `O-journal-prefix` witness), both found in review. *)
EXTENDS FiniteSets

CONSTANTS OrphanHolds, OrphanFromStart, AllSegments, RefuseUnkeepable, RefuseUnrestorable,
          MacCheck, HoldCheck, SaveDeferred, JournaledReads

Readers == {"R1", "R2"}

VARIABLES orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          fwdFailed, landed, unreadable, held, late, saved, cleared, relinked

vars == <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          fwdFailed, landed, unreadable, held, late, saved, cleared, relinked>>

Init ==
  \* Readers whose forward update failed: no completed op, so no step here.
  /\ fwdFailed \in SUBSET Readers
  \* Of those, the updates AWS applied before the call failed.
  /\ landed \in SUBSET fwdFailed
  \* Of those, the ones whose live value the MAC check cannot read.
  /\ unreadable \in SUBSET fwdFailed
  /\ orphaned \in SUBSET (Readers \ fwdFailed)
  /\ revertFails \in SUBSET (Readers \ fwdFailed)
  \* Readers holding a value the copy minted, recorded only as the mask.
  /\ credential \in SUBSET (Readers \ fwdFailed)
  \* Completed credential readers whose record a later attempt replaced.
  /\ relinked \in SUBSET (credential \ orphaned)
  \* Readers whose op is in a newer segment, replayed (as orphans) first.
  /\ newer \in SUBSET orphaned
  /\ keepable \in BOOLEAN
  /\ ran = newer \cup fwdFailed
  \* The reverts the replay recorded as failed.
  /\ failed = {}
  /\ on = [r \in Readers |-> IF r \in fwdFailed \ landed THEN "old" ELSE "copy"]
  /\ copy = "live"
  /\ held = {}
  \* Holders only a deferred keep, after other ops settled, adds.
  /\ late \in SUBSET Readers
  \* The holders the saved entry names; `cleared`: every holder a deploy found gone.
  /\ saved = {}
  /\ cleared = {}

\* A reader's step.  An orphaned reader stays on the copy; a reverted one
\* moves to its old configuration unless its revert fails, or it holds the
\* copy's minted value, which no revert can take back.  A relinked reader's
\* step settles against another resource: the one it wrote stays on the copy.
Revert(r) ==
  /\ r \notin ran
  /\ ran' = ran \cup {r}
  /\ on' = [on EXCEPT ![r] =
              IF r \in orphaned \/ r \in revertFails \/ r \in credential
              THEN "copy" ELSE "old"]
  /\ failed' = IF r \notin orphaned /\ r \notin relinked
                   /\ (r \in revertFails \/ (RefuseUnrestorable /\ r \in credential))
                THEN failed \cup {r} ELSE failed
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, copy,
                 fwdFailed, landed, unreadable, held, late, saved, cleared, relinked>>

\* The readers the copy's step sees as still using it.
\* What the replay knows: a failed revert, or an orphaned reader.
Holders ==
  {r \in Readers :
     \/ r \in failed
     \/ (on[r] = "copy" /\ OrphanHolds /\ r \in orphaned /\ (OrphanFromStart \/ r \in ran)
         /\ (AllSegments \/ r \notin newer))
     \/ (MacCheck /\ r \in fwdFailed /\ (on[r] = "copy" \/ r \in unreadable))
     \/ (JournaledReads /\ r \in relinked)}

Remove ==
  /\ copy = "live"
  \* A relinked reader's step is ordered before the copy's only by its journaled read.
  /\ \A r \in (Readers \ orphaned) \ (IF JournaledReads THEN {} ELSE relinked) : r \in ran
  /\ copy' = IF Holders = {} THEN "deleted"
             ELSE IF keepable THEN "kept"
             ELSE IF RefuseUnkeepable /\ Holders \cap (orphaned \cup fwdFailed) # {} THEN "refused"
             \* An arm that cannot keep the copy deletes it under a failed
             \* reader: outside #8469 (the PR body's "Not changed").
             ELSE "deleted"
  /\ held' = IF copy' = "kept" THEN Holders ELSE held
  /\ saved' = IF copy' = "kept" THEN (IF SaveDeferred THEN Holders ELSE Holders \ late) ELSE saved
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, late, cleared, relinked>>

\* A later deploy's cleanup of the kept copy.  A non-credential orphaned
\* reader's record names the copy's physical id; a credential reader's holds
\* only the mask, so only the hold keeps the copy for it.  A holder AWS reports
\* gone is dropped from the saved entry.
NextDeploy ==
  /\ copy \in {"kept", "gone"}
  /\ ran = Readers
  /\ copy' = IF copy = "gone" THEN "dropped"
             ELSE IF (\E r \in orphaned \ credential : on[r] = "copy")
                \/ (HoldCheck /\ \E r \in saved : on[r] # "gone")
             THEN "kept" ELSE "deleted"
  /\ cleared' = cleared \cup {r \in saved : on[r] = "gone"}
  /\ saved' = {r \in saved : on[r] # "gone"}
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, held, late, relinked>>

\* A later deploy, or an edit outside cdkd, moves the reader off the copy.
MoveOff(r) ==
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] = "copy"
  /\ on' = [on EXCEPT ![r] = "moved"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 fwdFailed, landed, unreadable, held, late, saved, cleared, relinked>>

\* The reader is deleted from AWS.
RemoveReader(r) ==
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] # "gone"
  /\ on' = [on EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 fwdFailed, landed, unreadable, held, late, saved, cleared, relinked>>

\* The user deletes the kept key in IAM; no reader is moved.
DeleteInIam ==
  /\ copy = "kept"
  /\ ran = Readers
  /\ copy' = "gone"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, held, late, saved, cleared, relinked>>

Done == ran = Readers /\ copy # "live" /\ UNCHANGED vars

Next == (\E r \in Readers : Revert(r) \/ MoveOff(r) \/ RemoveReader(r))
          \/ Remove \/ NextDeploy \/ DeleteInIam \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ orphaned \subseteq Readers /\ revertFails \subseteq Readers
  /\ credential \subseteq Readers /\ failed \subseteq Readers
  /\ newer \subseteq orphaned /\ ran \subseteq Readers
  /\ landed \subseteq fwdFailed /\ unreadable \subseteq fwdFailed
  /\ relinked \subseteq credential
  /\ on \in [Readers -> {"copy", "old", "moved", "gone"}]
  /\ copy \in {"live", "deleted", "kept", "refused", "gone", "dropped"}
  /\ held \subseteq Readers /\ saved \subseteq held /\ cleared \subseteq held

\* No reader `--orphan` left in AWS is on a copy the rollback deleted.
NoReaderOnDeletedCopy == copy = "deleted" => \A r \in orphaned : on[r] # "copy"

\* A reader whose failed update may hold the copy's credential is never left
\* on it deleted, keepable or not: the reversal refuses instead.
NoLandedReaderOnDeletedCopy == copy = "deleted" => \A r \in fwdFailed : on[r] # "copy"

\* A kept copy is deleted only once AWS reports every holder gone: never after
\* a move cdkd cannot prove, never under a holder the saved entry lost.
NoUnprovenRelease ==
  (copy = "deleted" /\ held # {}) => \A r \in held : r \in cleared

\* No holder still on the copy when it is deleted.
NoHeldReaderOnDeletedCopy == copy = "deleted" => \A r \in held : on[r] # "copy"

\* Where the copy can be kept, no reader at all (a failed one too, #7736) is
\* left on it deleted.
NoReaderOnDeletedKeepable ==
  (copy = "deleted" /\ keepable) => \A r \in Readers : on[r] # "copy"

\* The guard never keeps a copy nothing uses (no false keep): once every
\* reader moved off it, it is deleted, unless a reader's value could not be
\* read (kept fail-closed).  A reader moved off or gone since keeps it until
\* the user deletes the key or the next cleanup reads it gone.
NoNeedlessKeep ==
  (copy \in {"kept", "refused"} /\ ran = Readers) =>
    \E r \in Readers : on[r] \in {"copy", "moved", "gone"} \/ (MacCheck /\ r \in unreadable)
=============================================================================
