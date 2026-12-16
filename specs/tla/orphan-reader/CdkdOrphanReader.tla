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

   `OrphanHolds = FALSE` is main before #8469 (the `O-prefix` witness);
   `OrphanFromStart = FALSE` counts an orphan only after its step ran (the
   `O-ran-prefix` witness: the order lets the copy's step run first). *)
EXTENDS FiniteSets

CONSTANTS OrphanHolds, OrphanFromStart

Readers == {"R1", "R2"}

VARIABLES orphaned, revertFails, ran, on, copy

vars == <<orphaned, revertFails, ran, on, copy>>

Init ==
  /\ orphaned \in SUBSET Readers
  /\ revertFails \in SUBSET Readers
  /\ ran = {}
  /\ on = [r \in Readers |-> "copy"]
  /\ copy = "live"

\* A reader's step.  An orphaned reader stays on the copy; a reverted one
\* moves to its old configuration unless its revert fails.
Revert(r) ==
  /\ r \notin ran
  /\ ran' = ran \cup {r}
  /\ on' = [on EXCEPT ![r] =
              IF r \in orphaned \/ r \in revertFails THEN "copy" ELSE "old"]
  /\ UNCHANGED <<orphaned, revertFails, copy>>

\* The readers the copy's step sees as still using it.
Holders ==
  {r \in Readers :
     on[r] = "copy" /\
     \/ (r \in ran /\ r \notin orphaned)
     \/ (OrphanHolds /\ r \in orphaned /\ (OrphanFromStart \/ r \in ran))}

Remove ==
  /\ copy = "live"
  /\ \A r \in Readers \ orphaned : r \in ran
  /\ copy' = IF Holders = {} THEN "deleted" ELSE "kept"
  /\ UNCHANGED <<orphaned, revertFails, ran, on>>

Done == ran = Readers /\ copy # "live" /\ UNCHANGED vars

Next == (\E r \in Readers : Revert(r)) \/ Remove \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ orphaned \subseteq Readers /\ revertFails \subseteq Readers /\ ran \subseteq Readers
  /\ on \in [Readers -> {"copy", "old"}]
  /\ copy \in {"live", "deleted", "kept"}

\* No reader the rollback left in AWS is on a copy it deleted.
NoReaderOnDeletedCopy == copy = "deleted" => \A r \in Readers : on[r] # "copy"

\* The guard never keeps a copy nothing uses (no false keep): once every
\* reader moved off it, it is deleted.
NoNeedlessKeep ==
  (copy = "kept" /\ ran = Readers) => \E r \in Readers : on[r] = "copy"
=============================================================================
