--------------------------- MODULE CdkdOwedReaders ---------------------------
(* The readers of a value that state holds only as `***`, when a deploy sends
   the producer and then fails before it sends them (go-to-k/cdkd#9176). C is
   the producer, R reads C, Z reads R. A later plan compares `***` with `***`,
   so only a mark in the reader's own record tells it that the reader is behind.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/owed-readers.ts
     src/deployment/passed-secret-marks.ts
     src/deployment/rollback-executor/restored-producers.ts
     src/deployment/deploy-engine/execute/provision-node.ts

   Code map:
     Deploy(n, stop)  a deploy whose edit of C makes it return `n` (perhaps the
                      same value), run by provision-node.ts#provisionCreateUpdateNode,
                      with `--no-rollback`, or interrupted. `stop` is the reader
                      whose update fails. A producer that was sent marks the
                      readers this run has not sent:
                      owed-readers.ts#noteOwedReaders and
                      owed-readers.ts#withOwedReadsMarked (Mark, main). A mark
                      an earlier run left becomes one no rollback removes
                      (KeepEarlier, main).
     Again(stop)      a deploy of the same template: a marked reader is sent, or
                      refused aloud; with no mark it is reported unchanged.
     Rollback         `cdkd rollback` of the failed deploy. A mark whose
                      producers were all put back is removed:
                      restored-producers.ts#restoredProducers and
                      passed-secret-marks.ts#withoutRestoredResends (Clear,
                      main).

   Not modelled: a rotation behind a public edit of the producer, which marks
   the readers the same way, and a create-only reader, which is named and not
   replaced. *)

EXTENDS Naturals

CONSTANTS Mark, KeepEarlier, Clear, Runs

VARIABLES c, r, z, mr, mz, before, failed, runs, silent

vars == <<c, r, z, mr, mz, before, failed, runs, silent>>

Values == 0..2
\* "owed": a rollback of this run's producer removes it. "kept": only a send does.
MarkOf(m) == IF ~Mark THEN m
             ELSE IF m = "none" \/ ~KeepEarlier THEN "owed" ELSE "kept"
Snapshot == [c |-> c, r |-> r, mr |-> mr]

Init ==
  /\ c = 0 /\ r = 0 /\ z = 0 /\ mr = "none" /\ mz = "none"
  /\ before = [c |-> 0, r |-> 0, mr |-> "none"]
  /\ failed = "no" /\ runs = 0 /\ silent = FALSE

Send(value, stop) ==
  /\ c' = value
  /\ r' = IF stop = "R" THEN r ELSE value
  /\ mr' = IF stop = "R" THEN MarkOf(mr) ELSE "none"
  /\ z' = IF stop = "no" THEN value ELSE z
  /\ mz' = IF stop = "no" THEN "none" ELSE IF stop = "Z" THEN MarkOf(mz) ELSE mz
  /\ before' = Snapshot
  /\ failed' = stop
  /\ runs' = runs + 1

Deploy(n, stop) == runs < Runs /\ Send(n, stop) /\ UNCHANGED silent

Again(stop) ==
  /\ runs < Runs
  /\ IF mr # "none" THEN
       \/ Send(c, stop) /\ UNCHANGED silent
       \* The value cannot be read again: refused, naming the reader.
       \/ runs' = runs + 1 /\ failed' = "no" /\ UNCHANGED <<c, r, z, mr, mz, before, silent>>
     ELSE IF mz # "none" THEN
       /\ z' = r /\ mz' = "none" /\ failed' = "no" /\ runs' = runs + 1
       /\ UNCHANGED <<c, r, mr, before, silent>>
     ELSE
       /\ silent' = (r # c \/ z # r) /\ failed' = "no" /\ runs' = runs + 1
       /\ UNCHANGED <<c, r, z, mr, mz, before>>

Rollback ==
  /\ failed # "no" /\ failed' = "no"
  /\ c' = before.c
  /\ r' = IF failed = "Z" THEN before.r ELSE r
  /\ mr' = IF failed = "Z" THEN before.mr
           ELSE IF Clear /\ mr = "owed" THEN "none" ELSE mr
  /\ mz' = IF failed = "Z" /\ Clear /\ mz = "owed" THEN "none" ELSE mz
  /\ UNCHANGED <<z, before, runs, silent>>

Stops == {"no", "R", "Z"}
Next ==
  \/ \E n \in Values, stop \in Stops : Deploy(n, stop)
  \/ \E stop \in Stops : Again(stop)
  \/ Rollback
Spec == Init /\ [][Next]_vars

\* A reader that holds an old value is never reported as unchanged.
NeverSilent == ~silent
\* After one failed deploy and its rollback, the old template has nothing to send or refuse.
RollbackLeavesNothing == runs = 1 /\ failed = "no" => mr = "none" /\ mz = "none"
===============================================================================
