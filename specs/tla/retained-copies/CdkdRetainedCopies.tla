--------------------------- MODULE CdkdRetainedCopies ---------------------------
(* `cdkd rollback` over two journal segments of one resource R.  The newer one
   (S2) replaced R from copy a to b under `UpdateReplacePolicy: Retain`, so a
   stays live and S2's entry is its only record.  The older one (S1) may hold
   R's CREATE of a.  A later deploy may have left R's record on another copy c,
   or dropped it.  #9444: a replay that leaves a unrecorded (skip, `--orphan`,
   a hold) still popped S2, and a was live in AWS with nothing naming it.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/retained-copies.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/deployment/nested-child-journal.ts

   The fix (retained-copies.ts `keepUnrecordedRetainedCopies`, called by
   replay.ts before the pop, nested-child-journal.ts before a segment may be
   dropped, superseded-segments.ts `discardOrphanedPending` before nested
   records no parent replays are discarded): after a segment's replay, each old
   copy a retained replacement of that segment kept, which no record the last
   landed save holds names (state, rollback orphans, listed copies, the
   segment's imports; one type, id and, for an equal-id type, parent), is
   written to the stack's `retained.json` (Record), BEFORE the pop (BeforePop);
   a failed write keeps the segment.  The decision reads the end state, not
   the arm, so a copy the replay re-adopted (and an older CREATE then deletes),
   or an earlier run's stamped reversal re-adopted, adds nothing.

     Replay2  S2's reversal: re-adopt a when the record holds b (unless
              `--orphan`), else skip; the record is saved per step.
     Keep2    the retained.json write, or its failure (the run stops).
     Pop2     S2 leaves the journal.
     Replay1  S1's CREATE of a: delete a when the record holds it, else skip.
     Pop1     S1 leaves the journal.
     Crash    a kill at any point; the re-run replays what the journal keeps.

   Witnesses: Record = FALSE (`R-9444-prefix`), main before #9444; BeforePop =
   FALSE (`R-9444-order-prefix`): the write after the pop (WriteAfter) leaves a
   window where nothing names a, and a kill there loses it. *)
EXTENDS Naturals

CONSTANTS Record, BeforePop

VARIABLES rec, aLive, s1, s2, olderCreate, done2, kept, retained, stopped, crashes, endRec, owed

vars == <<rec, aLive, s1, s2, olderCreate, done2, kept, retained, stopped, crashes, endRec, owed>>

Init ==
  /\ rec \in {"b", "c", "none"}
  /\ aLive = TRUE
  /\ s1 = TRUE /\ s2 = TRUE
  /\ olderCreate \in BOOLEAN
  /\ done2 = FALSE /\ kept = FALSE /\ retained = FALSE /\ stopped = FALSE
  /\ crashes = 0 /\ endRec = "unset" /\ owed = FALSE

\* Write the copy, or fail and stop with the segment kept.
Write ==
  \/ retained' = TRUE /\ UNCHANGED stopped
  \/ stopped' = TRUE /\ UNCHANGED retained

Replay2 ==
  /\ s2 /\ ~done2 /\ ~stopped
  /\ \/ rec = "b" /\ rec' = "a"
     \/ UNCHANGED rec
  /\ done2' = TRUE
  /\ UNCHANGED <<aLive, s1, s2, olderCreate, kept, retained, stopped, crashes, endRec, owed>>

Keep2 ==
  /\ s2 /\ done2 /\ ~kept /\ ~stopped
  /\ endRec' = rec
  /\ IF Record /\ BeforePop /\ rec # "a" THEN Write ELSE UNCHANGED <<retained, stopped>>
  /\ kept' = TRUE
  /\ UNCHANGED <<rec, aLive, s1, s2, olderCreate, done2, crashes, owed>>

Pop2 ==
  /\ s2 /\ kept /\ ~stopped
  /\ s2' = FALSE
  /\ owed' = (Record /\ ~BeforePop /\ endRec # "a")
  /\ UNCHANGED <<rec, aLive, s1, olderCreate, done2, kept, retained, stopped, crashes, endRec>>

\* The witness's write after the pop: a separate step, so a kill can fall between.
WriteAfter ==
  /\ owed /\ ~stopped
  /\ Write
  /\ owed' = FALSE
  /\ UNCHANGED <<rec, aLive, s1, s2, olderCreate, done2, kept, crashes, endRec>>

Replay1 ==
  /\ ~s2 /\ s1 /\ ~stopped /\ ~owed
  /\ IF olderCreate /\ rec = "a"
       THEN rec' = "none" /\ aLive' = FALSE
       ELSE UNCHANGED <<rec, aLive>>
  /\ s1' = FALSE
  /\ UNCHANGED <<s2, olderCreate, done2, kept, retained, stopped, crashes, endRec, owed>>

\* A kill: the journal and the saved record stay; the next run starts S2 (if kept) again.
Crash ==
  /\ crashes < 1 /\ ~stopped /\ (s1 \/ s2 \/ owed)
  /\ crashes' = crashes + 1
  /\ done2' = FALSE /\ kept' = FALSE /\ owed' = FALSE
  /\ UNCHANGED <<rec, aLive, s1, s2, olderCreate, retained, stopped, endRec>>

Finished == (~s1 /\ ~s2 /\ ~owed) \/ stopped

Next == Replay2 \/ Keep2 \/ Pop2 \/ WriteAfter \/ Replay1 \/ Crash \/ (Finished /\ UNCHANGED vars)
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(Replay2) /\ WF_vars(Keep2) /\ WF_vars(Pop2) /\ WF_vars(WriteAfter)
  /\ WF_vars(Replay1)

TypeOK ==
  /\ rec \in {"a", "b", "c", "none"} /\ aLive \in BOOLEAN
  /\ s1 \in BOOLEAN /\ s2 \in BOOLEAN /\ olderCreate \in BOOLEAN
  /\ done2 \in BOOLEAN /\ kept \in BOOLEAN /\ retained \in BOOLEAN /\ stopped \in BOOLEAN
  /\ crashes \in 0..1 /\ endRec \in {"unset", "a", "b", "c", "none"} /\ owed \in BOOLEAN

\* RetainedNamed (#9444): a live retained copy is named by its record, S2's entry, or retained.json.
RetainedNamed == aLive => (rec = "a" \/ s2 \/ retained)
\* NoNeedlessEntry: in one run, a copy the replay put back as the record is never listed as
\* kept (a re-run that re-adopts what an earlier run's skip listed leaves that entry).
NoNeedlessEntry == retained /\ crashes = 0 => endRec # "a"
Finishes == <>Finished
=============================================================================
