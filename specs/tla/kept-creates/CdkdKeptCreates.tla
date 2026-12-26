--------------------------- MODULE CdkdKeptCreates ---------------------------
(* `cdkd rollback` over two kept journal segments, where the newer segment's
   replay keeps a created resource in state and an older segment's replay
   would delete the new copy that kept resource reads.  Found in review of
   #9398: #9400 -- the kept set lived inside one replay call, so the older
   segment's delete-first reversal deleted the copy the kept resource reads.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-scope.ts
     src/deployment/rollback-executor/kept-creates-run.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/deferred-readers.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/deployment/deploy-engine/rollback/settle.ts
     src/deployment/nested-child-journal.ts

   Resources: A (replaced delete-first by the older deploy: its old copy is
   gone, its new copy aNew is live and recorded), T (created by the newer
   deploy; its record depends on A, so it reads aNew) and L's listed copy
   (`supersededResources`, read by `listedCopyReaders`), which reads T when
   Listed.

   History (Init): segment S1 holds A's replacement, S2 (newer) holds T's
   CREATE.  Both are in the journal; T and aNew are live and in state.

   One run (rollback/replay.ts newest-first segment loop):
     StepT    S2's replay of T: kept in state when Listed (a listed copy reads
              it, replay-completed.ts `keptCreates`), else deleted.  A skip
              that leaves T's record on the failed deploy's copy while S2
              still pops (replay-completed.ts `leftOnFailedCopy`) is the same
              step with Listed = TRUE.
     PopS2    the segment pops (deferred-readers.ts `popCarryingMoves`, or the
              automatic rollback's own pop, settle.ts
              `settleJournalAfterCleanRollback`); when Persist (main) the same
              write carries the run's kept ids onto S1 (`keptCreates`,
              rollback-journal.ts `popRollbackJournalSegment`).
     StepA    S1's replay of A: its delete-first reversal deletes aNew unless
              a reader is known (replay-scope.ts
              `refuseRemovingOrphanReadersCopy`, fed by `keptCreatesOf`).  The
              kept ids it sees are the run's (Shared, main: one set per stack
              record name for the whole run, kept-creates-run.ts
              `keptCreatesFor`), else only what S1's own replay kept (none).
   A Ctrl-C may land between any two steps (MaxInterrupts); a re-run starts
   its kept set from what S1 carries (Persist; replay.ts
   `noteJournaledKeptCreates`), else empty.  A nested child's revert reads
   the same run set under its record name (nested-child-journal.ts), so the
   model covers it unchanged.

   OlderRevertsT: S1 also updated T, so S1's replay reverts T onto its record
   from before, which reads A's old copy; A's reversal must then go ahead.
   DropReplayed (main): a segment's replay drops from the run set every id it
   replays again (replay-completed.ts `keptCreates.delete`), and the pop
   writes the run set, not the popped segment's (rollback-journal.ts
   `popRollbackJournalSegment`).

   Witnesses: Shared = FALSE (`K-prefix`): main before #9400, every replay
   call had its own set; Persist = FALSE (`K-persist-prefix`): the set lived
   in memory, so a Ctrl-C after S2 popped left S1 with no evidence;
   DropReplayed = FALSE (`K-drop-prefix`): the set only grew, so A was held
   for a T that S1 had put back. *)
EXTENDS Naturals

CONSTANTS Listed, Shared, Persist, MaxInterrupts, OlderRevertsT, DropReplayed

VARIABLES tInState, tReadsNew, aNewLive, segs, runKept, s1Kept, failed, interrupts, phase

vars == <<tInState, tReadsNew, aNewLive, segs, runKept, s1Kept, failed, interrupts, phase>>

Init ==
  /\ tInState = TRUE /\ tReadsNew = TRUE /\ aNewLive = TRUE
  /\ segs = 2 /\ runKept = {} /\ s1Kept = {}
  /\ failed = FALSE /\ interrupts = 0 /\ phase = "T"

StepT ==
  /\ ~failed /\ segs = 2 /\ phase = "T"
  /\ IF Listed
       THEN /\ runKept' = runKept \cup {"T"} /\ UNCHANGED tInState
       ELSE /\ tInState' = FALSE /\ UNCHANGED runKept
  /\ phase' = "pop"
  /\ UNCHANGED <<tReadsNew, aNewLive, segs, s1Kept, failed, interrupts>>

PopS2 ==
  /\ ~failed /\ segs = 2 /\ phase = "pop"
  /\ segs' = 1
  /\ s1Kept' = IF Persist THEN s1Kept \cup runKept ELSE s1Kept
  /\ phase' = "A"
  /\ UNCHANGED <<tInState, tReadsNew, aNewLive, runKept, failed, interrupts>>

\* S1's replay: with OlderRevertsT, T's revert puts T back on a record that
\* reads A's old copy, as one step with A's reversal.
StepA ==
  /\ ~failed /\ segs = 1 /\ phase = "A"
  /\ LET carried == IF OlderRevertsT /\ DropReplayed THEN runKept \ {"T"} ELSE runKept
         seen == IF Shared THEN carried ELSE {}
         reader == tInState /\ "T" \in seen
     IN aNewLive' = (aNewLive /\ reader)
  /\ tReadsNew' = (tReadsNew /\ ~OlderRevertsT)
  /\ segs' = 0
  /\ UNCHANGED <<tInState, runKept, s1Kept, failed, interrupts, phase>>

Interrupt ==
  /\ ~failed /\ segs > 0 /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<tInState, tReadsNew, aNewLive, segs, runKept, s1Kept, phase>>

Rerun ==
  /\ failed /\ segs > 0
  /\ failed' = FALSE
  /\ runKept' = IF Persist /\ segs = 1 THEN s1Kept ELSE {}
  /\ phase' = IF segs = 2 THEN "T" ELSE "A"
  /\ UNCHANGED <<tInState, tReadsNew, aNewLive, segs, s1Kept, interrupts>>

Done == segs = 0 /\ UNCHANGED vars

Next == StepT \/ PopS2 \/ StepA \/ Interrupt \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepT) /\ WF_vars(PopS2) /\ WF_vars(StepA) /\ WF_vars(Rerun)

TypeOK ==
  /\ tInState \in BOOLEAN /\ tReadsNew \in BOOLEAN /\ aNewLive \in BOOLEAN /\ segs \in 0..2
  /\ runKept \subseteq {"T"} /\ s1Kept \subseteq {"T"} /\ failed \in BOOLEAN

\* KeptReadsLive (#9400): a created resource the rollback keeps in state never
\* reads a new copy the rollback deleted.
KeptReadsLive == tInState /\ tReadsNew => aNewLive
\* NoOverKeep: once nothing kept reads A's new copy, the finished rollback
\* reverses A rather than holding it.
NoOverKeep == (segs = 0 /\ ~(tInState /\ tReadsNew)) => ~aNewLive
Converges == <>(segs = 0)
=============================================================================
