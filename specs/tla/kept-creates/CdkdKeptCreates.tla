--------------------------- MODULE CdkdKeptCreates ---------------------------
(* `cdkd rollback` over two kept journal segments, where the newer segment's
   deploy wrote T, whose record depends on A, and an older segment's deploy
   replaced A.  Found in review of #9398: #9400 -- the older segment's replay
   knew nothing of what the newer one left in state, so its delete-first
   reversal deleted the copy of A that T, left on the newer deploy's copy,
   still reads.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/lasting-readers.ts
     src/deployment/rollback-executor/replay-scope.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/state/s3-state-backend/shared.ts
     src/deployment/nested-child-journal.ts

   One carried set, no verdicts: every pop or drop of a segment writes its op
   ids onto the next older segment in the same journal write (shared.ts
   `carrySupersededIds`), and the older segment's replay counts as a reader any
   record in state among those ids that depends on the target
   (replay-completed.ts `supersededReadersOf`, read by replay-scope.ts
   `refuseRemovingOrphanReadersCopy`).  The one exemption is a verdict, asked
   when the target's step runs: the older segment's own op on the id reverts
   the record or reads it as done, by the run's own evidence
   (`ownsRecordNow`); a record a later attempt replaced is a mismatch or a
   refused stale update, so it stays a reader.  The ids carried are a superset of the
   records the newer replay did not restore: a record it restored cleanly is
   counted too, which only holds A (the safe direction).  The model's T has no
   op in S1, so the exemption never applies to it.

   History (Init): S1 (older) holds A's delete-first replacement, S2 (newer)
   holds T's op.  T and A's new copy aNew are live and in state.

     StepT    S2's replay of T: leaves T on its deploy's copy (kept for a
              listed copy, or skipped), restores T to a record that still
              depends on A, or deletes T.  A re-run of S2 finds T as the
              first pass left it.
     PopS2    the pop, carrying S2's op ids onto S1 when Carry (main).
     StepA    S1's replay of A: deletes aNew unless a carried id names a
              record in state.
   A Ctrl-C may land between any two steps (MaxInterrupts); a re-run reads
   only the journal.  A nested child's revert derives the same set from its
   own journal (nested-child-journal.ts `newerJournalIds`), and the in-memory
   drop of a parent-less record carries like the on-disk one
   (superseded-segments.ts `withoutPendingParentSegments`).

   Chain: T reads R instead of A, and R, another delete-first replacement of
   S1, reads A; S1 replays A before R.  R's reversal is held while the kept T
   reads R, so R's new copy keeps reading A's.  Transitive (main): A's check
   counts R as a reader, since R's own reversal a lasting reader will hold
   (lasting-readers.ts `heldReadersOf`).

   Witnesses: Carry = FALSE (`K-prefix`), main before #9400: S1's replay was
   told nothing, and deleted the copy T reads; Transitive = FALSE
   (`K-chain-prefix`): A's check excused R as reversed, and R was then held on
   A's deleted copy. *)
EXTENDS Naturals

CONSTANTS Carry, MaxInterrupts, Chain, Transitive

VARIABLES tInState, tLeft, aNewLive, rHeld, segs, s1Carried, failed, interrupts, phase

vars == <<tInState, tLeft, aNewLive, rHeld, segs, s1Carried, failed, interrupts, phase>>

Init ==
  /\ tInState = TRUE /\ tLeft = TRUE /\ aNewLive = TRUE /\ rHeld = FALSE
  /\ segs = 2 /\ s1Carried = {}
  /\ failed = FALSE /\ interrupts = 0 /\ phase = "T"

StepT ==
  /\ ~failed /\ segs = 2 /\ phase = "T"
  /\ \/ UNCHANGED <<tInState, tLeft>>
     \/ tLeft /\ tLeft' = FALSE /\ UNCHANGED tInState
     \/ tLeft /\ tLeft' = FALSE /\ tInState' = FALSE
  /\ phase' = "pop"
  /\ UNCHANGED <<aNewLive, rHeld, segs, s1Carried, failed, interrupts>>

PopS2 ==
  /\ ~failed /\ segs = 2 /\ phase = "pop"
  /\ segs' = 1
  /\ s1Carried' = IF Carry THEN {"T"} ELSE {}
  /\ phase' = "A"
  /\ UNCHANGED <<tInState, tLeft, aNewLive, rHeld, failed, interrupts>>

\* With Chain, one step for A then R: A's check, then R's reversal, held while
\* the carried T reads R.
StepA ==
  /\ ~failed /\ segs = 1 /\ phase = "A"
  /\ LET tKept == tInState /\ "T" \in s1Carried
         reader == IF Chain THEN Transitive /\ tKept ELSE tKept
     IN /\ aNewLive' = (aNewLive /\ reader)
        /\ rHeld' = (Chain /\ tKept)
  /\ segs' = 0
  /\ UNCHANGED <<tInState, tLeft, s1Carried, failed, interrupts, phase>>

Interrupt ==
  /\ ~failed /\ segs > 0 /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<tInState, tLeft, aNewLive, rHeld, segs, s1Carried, phase>>

Rerun ==
  /\ failed /\ segs > 0
  /\ failed' = FALSE
  /\ phase' = IF segs = 2 THEN "T" ELSE "A"
  /\ UNCHANGED <<tInState, tLeft, aNewLive, rHeld, segs, s1Carried, interrupts>>

Done == segs = 0 /\ UNCHANGED vars

Next == StepT \/ PopS2 \/ StepA \/ Interrupt \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepT) /\ WF_vars(PopS2) /\ WF_vars(StepA) /\ WF_vars(Rerun)

TypeOK ==
  /\ tInState \in BOOLEAN /\ tLeft \in BOOLEAN /\ aNewLive \in BOOLEAN /\ rHeld \in BOOLEAN
  /\ segs \in 0..2
  /\ s1Carried \subseteq {"T"} /\ failed \in BOOLEAN

\* KeptReadsLive (#9400): a record the rollback left on the newer deploy's copy
\* never reads a new copy the rollback deleted.
KeptReadsLive == (~Chain /\ tInState /\ tLeft) \/ rHeld => aNewLive
\* The carried ids cover every record the newer replay did not restore.
CarriedCoversLeft == segs < 2 /\ phase # "pop" /\ tInState /\ tLeft => "T" \in s1Carried
Converges == <>(segs = 0)
=============================================================================
