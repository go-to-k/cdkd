--------------------------- MODULE CdkdMovedIdCleanup ---------------------------
(* `cdkd rollback` of a custom resource A whose handler derives its physical id
   from its properties: the failed deploy moved A's id from a to b, and three
   readers took b -- M, an SSM parameter the deploy updated, N, one it
   created, and F, one whose UPDATE onto b failed after AWS may have taken it
   (its record still names a).  A's revert answers a again, and the moved-id
   cleanup sends b its Delete once the segment's replay completes.  #9470: the
   cleanup checked only that no record held b as its physical id, so it
   deleted b while a reader whose revert failed, or that `--orphan` left on
   it, still named b.  #9515: it also missed F's attempt, and a re-run after
   an interrupt had lost what the interrupted run left live.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/left-live-reads.ts
     src/deployment/rollback-executor.ts

   The fix (replay-moved-id-cleanup.ts `runMovedIdCleanups`, through
   `movedIdReaders`): before the Delete, a record in state, a listed copy, or a
   created resource the replay dropped from state while leaving it live in AWS
   (replay-orphan-delete.ts `replayOrphanFlag`, `replayOrphanRetain`) whose
   dependencies name A and whose properties name b (or an attribute the revert
   changed) keeps b, listed for the next deploy (ReaderCheck).  N stands for
   every resource dropped from state but left live: a replacement's or a
   re-adopt's new copy kept by `UpdateReplacePolicy: Retain`, a failed CREATE
   kept by `DeletionPolicy: Retain`, and the same notes reaching a nested
   child's queue.  The dropped resources are noted per run, not per segment
   (`segmentCleanupOptions` keys them by the run's superseded host), so an
   older segment's cleanup sees what a newer one left (AcrossSegments);
   LeftLive switches the note off.  A failed op's attempt is noted from the
   segment's journal (`attemptReader`) and never settled, even by a revert:
   it keeps b for the run, a needless keep the next deploy deletes
   (AttemptReaders).  What the run left live is saved on the journal segment
   before each step's state save, which does not land without it, and before
   its pop (left-live-reads.ts `withLeftLiveReads`), so a re-run after an
   interrupt still knows it: Persist.

   History (Init): A is at b, and a is live (the forward deploy left it for its
   own cleanup).  M names b and is in state.  N names b and is in state, its
   op in A's segment or a newer one (nSeg).  F's record names a; its AWS
   resource names b unless AWS refused the update, its failed op in A's
   segment or a newer one (fSeg).

     StepN    N's rollback: deleted, or left live and dropped from state
              (`--orphan` or `DeletionPolicy: Retain`).  A newer segment's N
              runs before A's segment.
     StepF    F's failed op: reverted to a, or left on b (`--orphan`, no
              `--revert-failed`, a failed revert); its noted attempt stays.
     StepM    M's revert: back to a, or left on b (a failed revert, `--orphan`).
     Crash    the run stops before A's revert; the re-run keeps only what the
              journal holds.  F's op in A's segment is still journaled; a newer
              segment's, and N's step, are not.
     RevertA  A's revert answers a; b is queued for the cleanup.
     Cleanup  after every op of A's segment: delete b, or keep it for a reader.

   Witnesses: ReaderCheck = FALSE (`M-prefix`), main before #9470: b is deleted
   under M; LeftLive = FALSE (`M-left-prefix`): N, dropped from state, is not
   seen; AcrossSegments = FALSE (`M-seg-prefix`): N, dropped by a newer
   segment, is not seen by A's; AttemptReaders = FALSE (`M-attempt-prefix`),
   main before #9515: F's attempt is not seen; Persist = FALSE
   (`M-persist-prefix`), main before #9515: the re-run forgets N and a newer
   segment's F. *)
EXTENDS Naturals

CONSTANTS ReaderCheck, LeftLive, AcrossSegments, AttemptReaders, Persist

VARIABLES aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
          fAt, fDone, fNoted, fSeg, crashed

vars == <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
          fAt, fDone, fNoted, fSeg, crashed>>

Init ==
  /\ aAt = "b" /\ bLive = TRUE
  /\ mReads = "b" /\ mDone = FALSE
  /\ nLive = TRUE /\ nInState = TRUE /\ nDone = FALSE /\ noted = FALSE
  /\ queued = FALSE /\ cleaned = FALSE
  /\ nSeg \in {"same", "newer"}
  \* fAt = "a": AWS refused F's update, so its attempt is not noted.
  /\ fAt \in {"a", "b"} /\ fDone = FALSE /\ fNoted = (AttemptReaders /\ fAt = "b")
  /\ fSeg \in {"same", "newer"}
  /\ crashed = FALSE

StepN ==
  /\ ~nDone /\ ~cleaned
  /\ \/ nLive' = FALSE /\ UNCHANGED noted
     \/ nLive' = TRUE /\ noted' = (LeftLive /\ (nSeg = "same" \/ AcrossSegments))
  /\ nInState' = FALSE /\ nDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, queued, cleaned, nSeg, fAt, fDone, fNoted, fSeg, crashed>>

StepF ==
  /\ ~fDone /\ ~cleaned
  /\ fAt' \in (IF fAt = "a" THEN {"a"} ELSE {"a", "b"})
  /\ fNoted' = (fNoted /\ (fSeg = "same" \/ AcrossSegments))
  /\ fDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fSeg, crashed>>

StepM ==
  /\ ~mDone /\ (nSeg = "newer" => nDone) /\ (fSeg = "newer" => fDone)
  /\ mReads' \in {"a", "b"} /\ mDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed>>

Crash ==
  /\ ~crashed /\ aAt = "b"
  /\ crashed' = TRUE
  /\ noted' = (noted /\ Persist)
  \* An op not yet replayed is still journaled; a newer segment's left one was popped.
  /\ fNoted' = IF ~fDone THEN fNoted
               ELSE fNoted /\ (Persist \/ fSeg = "same")
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, queued, cleaned, nSeg,
                 fAt, fDone, fSeg>>

RevertA ==
  /\ aAt = "b" /\ (nSeg = "newer" => nDone) /\ (fSeg = "newer" => fDone)
  /\ aAt' = "a" /\ queued' = TRUE
  /\ UNCHANGED <<bLive, mReads, mDone, nLive, nInState, nDone, noted, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed>>

Cleanup ==
  /\ queued /\ ~cleaned /\ mDone /\ nDone /\ fDone
  /\ LET read == mReads = "b" \/ nInState \/ noted \/ fNoted
     IN bLive' = (bLive /\ ReaderCheck /\ read)
  /\ cleaned' = TRUE
  /\ UNCHANGED <<aAt, mReads, mDone, nLive, nInState, nDone, noted, queued, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed>>

Done == cleaned /\ UNCHANGED vars

Next == StepN \/ StepF \/ StepM \/ Crash \/ RevertA \/ Cleanup \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepN) /\ WF_vars(StepF) /\ WF_vars(StepM)
        /\ WF_vars(RevertA) /\ WF_vars(Cleanup)

TypeOK ==
  /\ aAt \in {"a", "b"} /\ bLive \in BOOLEAN /\ mReads \in {"a", "b"} /\ mDone \in BOOLEAN
  /\ nLive \in BOOLEAN /\ nInState \in BOOLEAN /\ nDone \in BOOLEAN /\ noted \in BOOLEAN
  /\ queued \in BOOLEAN /\ cleaned \in BOOLEAN /\ nSeg \in {"same", "newer"}
  /\ fAt \in {"a", "b"} /\ fDone \in BOOLEAN /\ fNoted \in BOOLEAN /\ fSeg \in {"same", "newer"}
  /\ crashed \in BOOLEAN

\* NoReaderOnDeletedId (#9470, #9515): b is never deleted while a live reader names it.
NoReaderOnDeletedId == ~bLive => mReads # "b" /\ ~nLive /\ fAt # "b"
\* NoNeedlessKeep: once nothing reads b and no failed attempt is noted, the cleanup deletes it.
NoNeedlessKeep == cleaned /\ mReads = "a" /\ ~nLive /\ fAt = "a" /\ ~fNoted => ~bLive
Converges == <>cleaned
=============================================================================
