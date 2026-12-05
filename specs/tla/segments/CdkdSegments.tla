---------------------------- MODULE CdkdSegments ----------------------------
(* `cdkd rollback` over several kept journal segments that replace the same
   resource, with the physical ids each segment recorded.  CdkdJournal.tla
   abstracts replacement UPDATEs away (one logical id, one physical id); this
   model is the journal's multi-segment replacement extension.  Found by the
   traits property test: #7746 -- an older segment's replacement op met a
   record a newer segment's replay had put back under a NEW id, skipped it as
   a later attempt's, and its reader was sent the id the forward deleted, on
   every re-run.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/plan/replay-order.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/cli/commands/rollback/replay.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/cli/commands/rollback/deferred-readers.ts
     src/deployment/deploy-engine/rollback/settle.ts

   Resources: P (delete-first replaced in every segment; each re-create mints
   a new physical id) and C (reads P by its physical id).

   History (Init): deploy 0 created P as id 1, C on 1.  Deploy 1 replaced P
   (1 deleted, 2 created), moved C onto 2, failed, and its automatic rollback
   could not re-create 1, so its segment S1 was kept.  Deploy 2
   (`--no-rollback`) replaced P again (2 -> 3), moved C onto 3, failed: S2.
   Each segment records P's old and new id and C's old reference.

   One rollback run (rollback/replay.ts newest-first segment loop) replays the
   newest segment: P's op, then C's (C's old record names P, so the order puts
   it after P's step, replay-order.ts).  P's op, by its record
   (classify.ts `classifyRollbackOp`):
     record = new id     reverse: delete it, re-create the old record under a
                         fresh id, note the moves old -> fresh, new -> fresh
     record = old id     already done
     record = a copy an earlier replay of THIS run re-created from this op's
                         NEW record (or its OLD one), with id evidence in the
                         run's moves: RecognizeRestored (TRUE on main, #7746
                         `recreatedNewCopy` / the moved skip-already-done arm)
                         reads it as the new copy (reverse) or the old one
                         (done, and its move rebuilt); FALSE = main before
                         #7746, the `S-7746-prefix` witness: skipped.
                         Bound: a re-run that starts after the newer segment
                         popped has no moves, so the evidence is gone; a
                         first run that converges never meets it.
   C's op reverts C onto its old reference with the run's moves applied
   (`withRevisionReaderProperties`); AWS refuses an id that is not live, the
   run stops and keeps the segment.  A segment whose ops all completed is
   popped.  Moves live in memory; Persist (TRUE on main, #7746's interrupt fix,
   deferred-readers.ts `popCarryingMoves`) carries them onto the older segment
   in the same journal write as the pop (`restoredMoves`), and a re-run starts
   from them.  The pop is driver-agnostic here: the automatic rollback's pop
   of its own segment carries its moves the same way (deploy-engine/rollback/
   settle.ts `settleJournalAfterCleanRollback`).  A Ctrl-C may land between any two steps (MaxInterrupts); FALSE
   = main before that fix, the `S-7746-persist-prefix` witness: a Ctrl-C after
   the newer segment popped leaves the older one with no evidence, and C is
   sent the deleted id 1 on every re-run. *)
EXTENDS Naturals, Sequences

CONSTANTS RecognizeRestored, Persist, MaxRuns, MaxInterrupts

VARIABLES recP, live, cref, next, copyOf, segs, moves, runs, failed, phase, interrupts

vars == <<recP, live, cref, next, copyOf, segs, moves, runs, failed, phase, interrupts>>

NoMoves == [i \in 1..10 |-> 0]
\* rm: the moves a newer segment's replay carried onto this one when it
\* popped (the journal's `restoredMoves`, rollback-journal.ts
\* popRollbackJournalSegment, one PUT with the pop).
Seg(old, new, cOld) == [old |-> old, new |-> new, cOld |-> cOld, rm |-> NoMoves]

Init ==
  /\ recP = 3 /\ live = {3} /\ cref = 3 /\ next = 4
  \* copyOf[id]: the id whose record a re-created copy was made from (0: none).
  /\ copyOf = [i \in 1..10 |-> 0]
  /\ segs = << Seg(1, 2, 1), Seg(2, 3, 2) >>
  /\ moves = NoMoves
  /\ runs = 1 /\ failed = FALSE /\ phase = "P" /\ interrupts = 0

\* P's op of the newest segment s (classify.ts `classifyRollbackOp`).
StepP ==
  /\ segs # << >> /\ ~failed /\ phase = "P"
  /\ LET s == segs[Len(segs)] IN
     \* The old copy put back (properties equal to its old record, no moves
     \* needed: the pre-#7746 skip-already-done arm, whose move a re-run
     \* rebuilds).  This op's NEW copy re-created by a newer segment, read as
     \* its own only with id evidence in the moves (RecognizeRestored, #7746
     \* `recreatedNewCopy`).
     LET asNew == recP = s.new \/ (RecognizeRestored /\ copyOf[recP] = s.new /\ moves[s.new] = recP)
         asOld == recP = s.old \/ copyOf[recP] = s.old
         n == next
     IN /\ recP' = IF asNew THEN n ELSE recP
        /\ live' = IF asNew THEN (live \ {recP}) \cup {n} ELSE live
        /\ moves' = IF asNew THEN [moves EXCEPT ![s.old] = n, ![recP] = n]
                    \* rebuilt as revision-readers.ts `noteReversalMove` does
                    \* (replay-completed.ts `reversedEarlier`): old -> record
                    \* and the op's new id -> record.
                    ELSE IF asOld /\ recP # s.old THEN [moves EXCEPT ![s.old] = recP, ![s.new] = recP]
                    ELSE moves
        /\ next' = IF asNew THEN n + 1 ELSE next
        /\ copyOf' = IF asNew THEN [copyOf EXCEPT ![n] = s.old] ELSE copyOf
  /\ phase' = "C"
  /\ UNCHANGED <<cref, segs, runs, failed, interrupts>>

\* C's op: reverted onto its old reference with the moves applied
\* (`withRevisionReaderProperties`); AWS refuses an id that is not live.
\* All done: the segment pops, carrying the run's moves onto the older one
\* when Persist (TRUE on main, #7746's interrupt fix).
StepC ==
  /\ segs # << >> /\ ~failed /\ phase = "C"
  /\ LET s == segs[Len(segs)]
         target == IF moves[s.cOld] # 0 THEN moves[s.cOld] ELSE s.cOld
         rest == SubSeq(segs, 1, Len(segs) - 1)
         carry(t) == [t EXCEPT !.rm = [i \in 1..10 |-> IF moves[i] # 0 THEN moves[i] ELSE t.rm[i]]]
     IN IF target \in live
          THEN /\ cref' = target
               /\ segs' = IF Persist /\ rest # << >>
                            THEN [rest EXCEPT ![Len(rest)] = carry(rest[Len(rest)])]
                            ELSE rest
               /\ phase' = "P"
               /\ UNCHANGED failed
          ELSE /\ failed' = TRUE /\ UNCHANGED <<cref, segs, phase>>
  /\ UNCHANGED <<recP, live, next, copyOf, moves, runs, interrupts>>

\* Ctrl-C between any two steps: the run stops; the journal keeps what it has.
Interrupt ==
  /\ segs # << >> /\ ~failed /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<recP, live, cref, next, copyOf, segs, moves, runs, phase>>

\* A run that stopped is re-run: its moves start from what the newest
\* remaining segment carries (Persist), else from none (they lived in memory).
Rerun ==
  /\ failed /\ runs < MaxRuns /\ segs # << >>
  /\ failed' = FALSE /\ runs' = runs + 1 /\ phase' = "P"
  /\ moves' = IF Persist THEN segs[Len(segs)].rm ELSE NoMoves
  /\ UNCHANGED <<recP, live, cref, next, copyOf, segs, interrupts>>

Done == (segs = << >> \/ (failed /\ runs >= MaxRuns)) /\ UNCHANGED vars

Next == StepP \/ StepC \/ Interrupt \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepP) /\ WF_vars(StepC) /\ WF_vars(Rerun)

TypeOK == recP \in 1..10 /\ cref \in 1..10 /\ runs \in 1..MaxRuns /\ failed \in BOOLEAN

\* ReplayConverges (#7746): within MaxRuns re-runs (one per Ctrl-C, at any
\* point) the journal empties, with C on P's live, recorded copy.
ReplayConverges == ~(failed /\ runs >= MaxRuns)
\* ...and, under fairness, it does empty.
Converges == <>(segs = << >>)
ReaderOnLive == segs = << >> => (cref = recP /\ cref \in live)
=============================================================================
