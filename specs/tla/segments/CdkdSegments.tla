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
     src/cli/commands/rollback/replay.ts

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
   run stops and keeps the segment.  Moves live in memory: a re-run starts
   with none (`copyOf`, the record's properties, is what survives).  A
   segment whose ops all completed is popped. *)
EXTENDS Naturals, Sequences

CONSTANTS RecognizeRestored, MaxRuns

VARIABLES recP, live, cref, next, copyOf, segs, moves, runs, failed

vars == <<recP, live, cref, next, copyOf, segs, moves, runs, failed>>

Seg(old, new, cOld) == [old |-> old, new |-> new, cOld |-> cOld]

Init ==
  /\ recP = 3 /\ live = {3} /\ cref = 3 /\ next = 4
  \* copyOf[id]: the id whose record a re-created copy was made from (0: none).
  /\ copyOf = [i \in 1..10 |-> 0]
  /\ segs = << Seg(1, 2, 1), Seg(2, 3, 2) >>
  /\ moves = [i \in 1..10 |-> 0]
  /\ runs = 1 /\ failed = FALSE

Subst(i) == IF moves[i] # 0 THEN moves[i] ELSE i

\* P's op of segment s, then C's, in one step each run (no interleaving
\* matters here: the run is sequential).
ReplayNewest ==
  /\ segs # << >> /\ ~failed
  /\ LET s == segs[Len(segs)] IN
     \* Recognised only with id evidence from this run's moves (an id moved
     \* to the record's) and equal properties (`copyOf`): classify.ts
     \* `recreatedNewCopy` / the moved skip-already-done arm.
     LET isTarget == \E i \in 1..10 : moves[i] = recP
         asNew == recP = s.new \/ (RecognizeRestored /\ copyOf[recP] = s.new /\ moves[s.new] = recP)
         asOld == recP = s.old \/ (RecognizeRestored /\ copyOf[recP] = s.old /\ isTarget)
         n == next
         recP2 == IF asNew THEN n ELSE recP
         live2 == IF asNew THEN (live \ {recP}) \cup {n} ELSE live
         moves2 == IF asNew THEN [moves EXCEPT ![s.old] = n, ![recP] = n]
                   ELSE IF asOld /\ recP # s.old THEN [moves EXCEPT ![s.old] = recP]
                   ELSE moves
         target == IF moves2[s.cOld] # 0 THEN moves2[s.cOld] ELSE s.cOld
     IN /\ recP' = recP2 /\ live' = live2 /\ moves' = moves2
        /\ next' = IF asNew THEN n + 1 ELSE next
        /\ copyOf' = IF asNew THEN [copyOf EXCEPT ![n] = s.old] ELSE copyOf
        /\ IF target \in live2
             THEN /\ cref' = target /\ segs' = SubSeq(segs, 1, Len(segs) - 1)
                  /\ UNCHANGED failed
             ELSE /\ failed' = TRUE /\ UNCHANGED <<cref, segs>>
  /\ UNCHANGED runs

\* A run that stopped on a failure is re-run: moves start empty.
Rerun ==
  /\ failed /\ runs < MaxRuns
  /\ failed' = FALSE /\ runs' = runs + 1 /\ moves' = [i \in 1..10 |-> 0]
  /\ UNCHANGED <<recP, live, cref, next, copyOf, segs>>

Done == (segs = << >> \/ (failed /\ runs >= MaxRuns)) /\ UNCHANGED vars

Next == ReplayNewest \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(ReplayNewest) /\ WF_vars(Rerun)

TypeOK == recP \in 1..10 /\ cref \in 1..10 /\ runs \in 1..MaxRuns /\ failed \in BOOLEAN

\* ReplayConverges (#7746): within MaxRuns re-runs the journal empties, with
\* C on P's live, recorded copy.
ReplayConverges == ~(failed /\ runs >= MaxRuns)
\* ...and, under fairness, it does empty.
Converges == <>(segs = << >>)
ReaderOnLive == segs = << >> => (cref = recP /\ cref \in live)
=============================================================================
