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
     src/deployment/deploy-engine/credential-sends.ts
     src/deployment/credential-whole-writes.ts
     src/provisioning/sent-whole-values.ts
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
                 cleanup deletes it only once each is proven off it
                 (`credentialHeldCopies`), by a proven exit only: a later
                 deploy's completed write that sent the holding property
                 (`MoveOffWrite`, credential-sends.ts), a verbatim read
                 showing another value (a failed reader with a journaled
                 position, not `unreadable`), or the copy deleted in IAM
                 (`DeleteInIam`: the cleanup drops the entry, sending no
                 delete).  `MoveOffUnproven` moves a reader without proof (a
                 patch that did not send the key, an edit outside cdkd).
     SaveDeferred  holders a deferred keep adds (`late`) are saved before
                 anything else runs (finish.ts `keep`), so the next deploy
                 reads them.

   `OrphanHolds = FALSE` is main before #8469 (the `O-prefix` witness);
   `OrphanFromStart = FALSE` counts an orphan only after its step ran (the
   `O-ran-prefix` witness: the order lets the copy's step run first);
   `AllSegments = FALSE` reads only the replayed segment (the `O-seg-prefix`
   witness) and `RefuseUnkeepable = FALSE` deletes an unkeepable copy (the
   `O-keep-prefix` witness), both found in review.  `RefuseUnrestorable =
   FALSE` is main before #8832 (the `O-cred-prefix` witness), and `MacCheck =
   FALSE` main before #8841 (the `O-landed-prefix` witness); `HoldCheck =
   FALSE` lets the next deploy delete a kept copy its credential readers still
   hold (the `O-held-prefix` witness), `SaveDeferred = FALSE` saves only
   the first holders (the `O-save-prefix` witness), and `DeclaredOnly = FALSE`
   takes an undeclared write as a proof (the `O-send-prefix` witness), and
   `SentMacCheck = FALSE` takes a declared write that re-sent the credential
   (a dynamic reference to another holder, a Cloud Control `remove` AWS kept)
   as a proof (the `O-recarry-prefix` witness), `ProvenanceCheck = FALSE` takes
   a write whose value embeds the credential (a JSON secret read through
   `{{resolve:...}}`) as a proof (the `O-embed-prefix` witness), and
   `PathCheck = FALSE` takes a write of a holder with no recorded position as
   one (the `O-pathless-prefix` witness), and `RouteCheck = FALSE` takes a
   Cloud Control write, whose patch can merge, as one (the `O-cc-prefix`
   witness), all found in review.  `TaintCheck = FALSE` lets a verbatim read
   release a reader whose write may have embedded the credential, which then
   MACs unequal (the `O-taint-prefix` witness), and `TaintPersists = FALSE`
   keeps that mark for one deploy only (the `O-taintsave-prefix` witness). *)
EXTENDS FiniteSets

CONSTANTS OrphanHolds, OrphanFromStart, AllSegments, RefuseUnkeepable, RefuseUnrestorable,
          MacCheck, HoldCheck, SaveDeferred, DeclaredOnly, SentMacCheck, ProvenanceCheck,
          PathCheck, RouteCheck, TaintCheck, TaintPersists

Readers == {"R1", "R2"}
\* A holder known only to read the credential somewhere in a property: no position.
Pathless == {"R2"}

VARIABLES orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          fwdFailed, landed, unreadable, held, late, saved, sent, cleared,
          embedded, tainted

vars == <<orphaned, revertFails, credential, newer, keepable, ran, failed, on, copy,
          fwdFailed, landed, unreadable, held, late, saved, sent, cleared,
          embedded, tainted>>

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
  \* The holders the saved entry names, and those this deploy's completed writes
  \* proved off (per deploy).  `cleared`: every holder any deploy proved off.
  /\ saved = {}
  /\ sent = {}
  /\ cleared = {}
  \* Readers whose live value holds the credential inside a longer one, and
  \* those a write that could carry it marked (`tainted`, kept in state).
  /\ embedded = {}
  /\ tainted = {}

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
                 fwdFailed, landed, unreadable, held, late, saved, sent, cleared,
                 embedded, tainted>>

\* The readers the copy's step sees as still using it.
\* What the replay knows: a failed revert, or an orphaned reader.
Holders ==
  {r \in Readers :
     \/ r \in failed
     \/ (on[r] = "copy" /\ OrphanHolds /\ r \in orphaned /\ (OrphanFromStart \/ r \in ran)
         /\ (AllSegments \/ r \notin newer))
     \/ (MacCheck /\ r \in fwdFailed /\ (on[r] = "copy" \/ r \in unreadable))}

Remove ==
  /\ copy = "live"
  /\ \A r \in Readers \ orphaned : r \in ran
  /\ copy' = IF Holders = {} THEN "deleted"
             ELSE IF keepable THEN "kept"
             ELSE IF RefuseUnkeepable /\ Holders \cap (orphaned \cup fwdFailed) # {} THEN "refused"
             \* An arm that cannot keep the copy deletes it under a failed
             \* reader: outside #8469 (the PR body's "Not changed").
             ELSE "deleted"
  /\ held' = IF copy' = "kept" THEN Holders ELSE held
  /\ saved' = IF copy' = "kept" THEN (IF SaveDeferred THEN Holders ELSE Holders \ late) ELSE saved
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, late, sent, cleared, embedded, tainted>>

\* A holder proven off the kept copy: a completed write sent another value, or
\* a verbatim read (a journaled position) shows another one.
ProvenOff(r) ==
  \/ r \in sent
  \* An embedded value reads back unequal although the reader still uses it.
  \/ (r \in fwdFailed \ unreadable /\ (on[r] # "copy" \/ r \in embedded)
      /\ ~(TaintCheck /\ r \in tainted))

\* A later deploy's cleanup of the kept copy.  A non-credential orphaned
\* reader's record names the copy's physical id; a credential reader's holds
\* only the mask, so only the hold keeps the copy for it.  A holder proven off
\* is dropped from the saved entry, so its proof outlives this deploy's `sent`.
NextDeploy ==
  /\ copy \in {"kept", "gone"}
  /\ ran = Readers
  /\ copy' = IF copy = "gone" THEN "dropped"
             ELSE IF (\E r \in orphaned \ credential : on[r] = "copy")
                \/ (HoldCheck /\ \E r \in saved : ~ProvenOff(r))
             THEN "kept" ELSE "deleted"
  /\ cleared' = cleared \cup {r \in saved : ProvenOff(r)}
  /\ saved' = {r \in saved : ~ProvenOff(r)}
  /\ sent' = {}
  /\ tainted' = IF TaintPersists THEN tainted ELSE {}
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, held, late, embedded>>

\* A later deploy completes a write of the reader.  Only a write the provider
\* declared carried the holding value whole moves the reader off and proves it
\* (`declared`); an undeclared one (a skipped `SecretString`) leaves the value.
\* `DeclaredOnly = FALSE` counts an undeclared write as a proof too.  A declared
\* write can re-send the credential exactly, which the sent leaf's MAC tells
\* apart (`SentMacCheck`), or embedded in a longer value, which only the value's
\* template provenance does (`ProvenanceCheck`); a pathless holder's write has
\* no position to check, so it proves nothing (`PathCheck`).  A Cloud Control
\* patch can merge, leaving the old value beside the sent one (`RouteCheck`).
MoveOffWrite(r, declared, carries, cc) ==
  /\ copy = "kept"
  \* A later deploy: the rollback has finished.
  /\ ran = Readers
  /\ on[r] = "copy"
  /\ on' = IF declared /\ carries = "none" /\ ~cc THEN [on EXCEPT ![r] = "moved"] ELSE on
  /\ sent' = IF (declared \/ ~DeclaredOnly)
               \* Both checks read the sent leaf at the holder's position.
               /\ ~(carries = "exact" /\ SentMacCheck /\ r \notin Pathless)
               /\ ~(carries = "embedded" /\ ProvenanceCheck /\ r \notin Pathless)
               /\ ~(r \in Pathless /\ PathCheck)
               /\ ~(cc /\ RouteCheck)
            THEN sent \cup {r} ELSE sent
  \* A clean audited write replaces the whole value at a known position.
  /\ LET clean == declared /\ carries = "none" /\ ~cc /\ r \notin Pathless
     IN /\ embedded' = IF carries = "embedded" THEN embedded \cup {r}
                       ELSE IF clean THEN embedded \ {r} ELSE embedded
        /\ tainted' = IF carries # "none" THEN tainted \cup {r}
                      ELSE IF clean THEN tainted \ {r} ELSE tainted
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 fwdFailed, landed, unreadable, held, late, saved, cleared>>

\* The reader moves off without proof (an unsent property, an edit outside cdkd).
MoveOffUnproven(r) ==
  /\ copy = "kept"
  /\ ran = Readers
  /\ on[r] = "copy"
  /\ on' = [on EXCEPT ![r] = "moved"]
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, copy,
                 fwdFailed, landed, unreadable, held, late, saved, sent, cleared,
                 embedded, tainted>>

\* The user deletes the kept key in IAM; no reader is moved.
DeleteInIam ==
  /\ copy = "kept"
  /\ ran = Readers
  /\ copy' = "gone"
  /\ UNCHANGED <<orphaned, revertFails, credential, newer, keepable, ran, failed, on,
                 fwdFailed, landed, unreadable, held, late, saved, sent, cleared,
                 embedded, tainted>>

Done == ran = Readers /\ copy # "live" /\ UNCHANGED vars

Next == (\E r \in Readers, d, cc \in BOOLEAN, c \in {"none", "exact", "embedded"} :
            Revert(r) \/ MoveOffWrite(r, d, c, cc) \/ MoveOffUnproven(r))
          \/ Remove \/ NextDeploy \/ DeleteInIam \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ orphaned \subseteq Readers /\ revertFails \subseteq Readers
  /\ credential \subseteq Readers /\ failed \subseteq Readers
  /\ newer \subseteq orphaned /\ ran \subseteq Readers
  /\ landed \subseteq fwdFailed /\ unreadable \subseteq fwdFailed
  /\ on \in [Readers -> {"copy", "old", "moved"}]
  /\ copy \in {"live", "deleted", "kept", "refused", "gone", "dropped"}
  /\ held \subseteq Readers /\ saved \subseteq held /\ sent \subseteq Readers
  /\ cleared \subseteq held
  /\ embedded \subseteq Readers /\ tainted \subseteq Readers

\* No reader `--orphan` left in AWS is on a copy the rollback deleted.
NoReaderOnDeletedCopy == copy = "deleted" => \A r \in orphaned : on[r] # "copy"

\* Where the copy can be kept, no reader at all (a failed one too, #7736) is
\* left on it deleted.
\* A reader whose failed update may hold the copy's credential is never left
\* on it deleted, keepable or not: the reversal refuses instead.
NoLandedReaderOnDeletedCopy == copy = "deleted" => \A r \in fwdFailed : on[r] # "copy"

\* A kept copy is deleted only once every holder is proven off it: never by a
\* move cdkd cannot prove, never under a holder the saved entry lost.
NoUnprovenRelease ==
  (copy = "deleted" /\ held # {}) => \A r \in held : r \in cleared

\* No holder still on the copy when it is deleted.
NoHeldReaderOnDeletedCopy == copy = "deleted" => \A r \in held : on[r] # "copy"

NoReaderOnDeletedKeepable ==
  (copy = "deleted" /\ keepable) => \A r \in Readers : on[r] # "copy"

\* The guard never keeps a copy nothing uses (no false keep): once every
\* reader moved off it, it is deleted, unless a reader's value could not be
\* read (kept fail-closed).  A reader a later deploy moved off waits for the
\* next cleanup.
NoNeedlessKeep ==
  (copy \in {"kept", "refused"} /\ ran = Readers) =>
    \E r \in Readers : on[r] \in {"copy", "moved"} \/ (MacCheck /\ r \in unreadable)
=============================================================================
