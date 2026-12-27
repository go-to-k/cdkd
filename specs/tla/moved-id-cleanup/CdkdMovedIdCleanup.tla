--------------------------- MODULE CdkdMovedIdCleanup ---------------------------
(* `cdkd rollback` of a custom resource A whose handler derives its physical id
   from its properties: the failed deploy moved A's id from a to b, and two
   readers took b -- M, an SSM parameter the deploy updated, and N, one it
   created.  A's revert answers a again, and the moved-id cleanup sends b its
   Delete once the segment's replay completes.  #9470: the cleanup checked only
   that no record held b as its physical id, so it deleted b while a reader
   whose revert failed, or that `--orphan` left on it, still named b.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts

   The fix (replay-moved-id-cleanup.ts `runMovedIdCleanups`, through
   `movedIdReaders`): before the Delete, a record in state, a listed copy, or a
   created resource the replay dropped from state while leaving it live in AWS
   (replay-orphan-delete.ts `replayOrphanFlag`, `replayOrphanRetain`) whose
   dependencies name A and whose properties name b (or an attribute the revert
   changed) keeps b, listed for the next deploy (ReaderCheck).  N stands for
   every resource dropped from state but left live, a replacement's new copy
   kept by `UpdateReplacePolicy: Retain` included.  The dropped resources are noted per run, not per
   segment (`segmentCleanupOptions` keys them by the run's superseded host), so
   an older segment's cleanup sees what a newer one left (AcrossSegments);
   LeftLive switches the note off.

   History (Init): A is at b, and a is live (the forward deploy left it for its
   own cleanup).  M names b and is in state.  N names b and is in state, its
   op in A's segment or a newer one (nSeg).

     StepN    N's rollback: deleted, or left live and dropped from state
              (`--orphan` or `DeletionPolicy: Retain`).  A newer segment's N
              runs before A's segment.
     StepM    M's revert: back to a, or left on b (a failed revert, `--orphan`).
     RevertA  A's revert answers a; b is queued for the cleanup.
     Cleanup  after every op of A's segment: delete b, or keep it for a reader.

   Witnesses: ReaderCheck = FALSE (`M-prefix`), main before #9470: b is deleted
   under M; LeftLive = FALSE (`M-left-prefix`): N, dropped from state, is not
   seen; AcrossSegments = FALSE (`M-seg-prefix`): N, dropped by a newer
   segment, is not seen by A's. *)
EXTENDS Naturals

CONSTANTS ReaderCheck, LeftLive, AcrossSegments

VARIABLES aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg

vars == <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg>>

Init ==
  /\ aAt = "b" /\ bLive = TRUE
  /\ mReads = "b" /\ mDone = FALSE
  /\ nLive = TRUE /\ nInState = TRUE /\ nDone = FALSE /\ noted = FALSE
  /\ queued = FALSE /\ cleaned = FALSE
  /\ nSeg \in {"same", "newer"}

StepN ==
  /\ ~nDone /\ ~cleaned
  /\ \/ nLive' = FALSE /\ UNCHANGED noted
     \/ nLive' = TRUE /\ noted' = (LeftLive /\ (nSeg = "same" \/ AcrossSegments))
  /\ nInState' = FALSE /\ nDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, queued, cleaned, nSeg>>

StepM ==
  /\ ~mDone /\ (nSeg = "newer" => nDone)
  /\ mReads' \in {"a", "b"} /\ mDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, nLive, nInState, nDone, noted, queued, cleaned, nSeg>>

RevertA ==
  /\ aAt = "b" /\ (nSeg = "newer" => nDone)
  /\ aAt' = "a" /\ queued' = TRUE
  /\ UNCHANGED <<bLive, mReads, mDone, nLive, nInState, nDone, noted, cleaned, nSeg>>

Cleanup ==
  /\ queued /\ ~cleaned /\ mDone /\ nDone
  /\ LET read == mReads = "b" \/ nInState \/ noted
     IN bLive' = (bLive /\ ReaderCheck /\ read)
  /\ cleaned' = TRUE
  /\ UNCHANGED <<aAt, mReads, mDone, nLive, nInState, nDone, noted, queued, nSeg>>

Done == cleaned /\ UNCHANGED vars

Next == StepN \/ StepM \/ RevertA \/ Cleanup \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepN) /\ WF_vars(StepM) /\ WF_vars(RevertA) /\ WF_vars(Cleanup)

TypeOK ==
  /\ aAt \in {"a", "b"} /\ bLive \in BOOLEAN /\ mReads \in {"a", "b"} /\ mDone \in BOOLEAN
  /\ nLive \in BOOLEAN /\ nInState \in BOOLEAN /\ nDone \in BOOLEAN /\ noted \in BOOLEAN
  /\ queued \in BOOLEAN /\ cleaned \in BOOLEAN /\ nSeg \in {"same", "newer"}

\* NoReaderOnDeletedId (#9470): b is never deleted while a live reader names it.
NoReaderOnDeletedId == ~bLive => mReads # "b" /\ ~nLive
\* NoNeedlessKeep: once nothing reads b, the cleanup deletes it.
NoNeedlessKeep == cleaned /\ mReads = "a" /\ ~nLive => ~bLive
Converges == <>cleaned
=============================================================================
