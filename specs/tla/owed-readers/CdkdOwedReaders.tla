--------------------------- MODULE CdkdOwedReaders ---------------------------
(* The readers of a value that state holds only as `***`, when a deploy sends
   the producer and then fails before it sends them (go-to-k/cdkd#9176). C is
   the producer, R reads C, Z reads R. A later plan compares `***` with `***`,
   so only a mark in the reader's own record, or the producer's record that
   still names the earlier value, tells it that the reader is behind.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/owed-readers.ts
     src/deployment/deploy-engine/noecho-macs.ts
     src/deployment/deploy-engine/sent-verdicts.ts
     src/deployment/deploy-engine/update/provision-update.ts
     src/deployment/deploy-engine/update/unsent-credential-reads.ts
     src/deployment/secret-resends.ts
     src/deployment/rollback-executor/restored-producers.ts
     src/deployment/deploy-engine/execute/provision-node.ts

   Code map:
     Deploy(n, stop)  a deploy whose template makes C hold `n`, run by
                      provision-node.ts#provisionCreateUpdateNode. It plans
                      from C's record, `cr`, which differs from `c` after an
                      update AWS applied and cdkd did not save; it sends C where
                      AWS holds another value, then the readers that must
                      follow. `stop` is where the run ends:
                        "C"      AWS applied C, which reported a failure: its
                                 record is marked (`cm`),
                                 noecho-macs.ts#dropFailedUpdateMacs.
                        "Ckill"  cdkd was killed before the save.
                        "R" "Z"  the reader's update was refused.
                        "Rlost"  AWS applied R, and its save was lost.
                      The save that records C marks the readers this run has
                      not sent: owed-readers.ts#noteOwedReaders and
                      owed-readers.ts#withOwedReadsMarked (Mark, main). A mark
                      an earlier run left becomes one no rollback removes,
                      marked again by this run or not (KeepEarlier, main). A producer that AWS already holds is
                      not sent, but its record still owes its readers
                      (HeldMoved, main). Whether a reader's producer moved is
                      sent-verdicts.ts#secretMoveOf, which
                      update/provision-update.ts asks before it skips or sends;
                      a send drops the reader's own mark.
     Leave(n)         the value cannot be read again: the reader is named and not
                      sent, and its mark stays, so each later run names it too:
                      update/unsent-credential-reads.ts#leavesUnresolvedReads.
                      The mark alone never fails the run; a reader with another
                      change to send fails it by name, and is not sent either.
     Rollback(back)   `cdkd rollback`, or the automatic one, of the failed
                      deploy. `back` is whether C got its earlier value: where
                      state holds it as `***` and `maskedSources` has nothing
                      to build it from, only the value AWS holds now can be
                      sent. A mark whose producers were all put back is
                      removed: restored-producers.ts#restoredProducers and
                      secret-resends.ts#withoutRestoredResends (Clear,
                      main), never on two equal masks (RestoreProof, main). R
                      was sent the new value and its earlier one is masked, so
                      it stays, and is marked:
                      restored-producers.ts#markUnrevertedReaders (Unreverted,
                      main).

   Not modelled: a rotation behind a public edit of the producer, or inside a
   nested stack (deploy-engine/producer-moves.ts, output-generations.ts), which
   marks the readers the same way; the row of a nested stack whose rollback left
   such a mark, which makes the next deploy run that stack
   (secret-resends.ts#runAgainForOwed); a create-only reader, which is replaced only
   where the move is proven, else kept, named and marked; and
   `rollback --revert-failed` of a reader whose own update failed, which sends
   back what AWS holds and marks it. *)

EXTENDS Naturals

CONSTANTS Mark, KeepEarlier, Clear, HeldMoved, RestoreProof, Unreverted, Runs

VARIABLES c, cr, cm, r, z, mr, mz, before, failed, runs, silent, undone

vars == <<c, cr, cm, r, z, mr, mz, before, failed, runs, silent, undone>>

Values == 0..2
\* "owed": a rollback of this run's producer removes it. "kept": only a send does.
MarkOf(m) == IF ~Mark THEN m
             ELSE IF m = "none" \/ ~KeepEarlier THEN "owed" ELSE "kept"

Init ==
  /\ c = 0 /\ cr = 0 /\ cm = FALSE /\ r = 0 /\ z = 0 /\ mr = "none" /\ mz = "none"
  /\ before = 0 /\ failed = "no" /\ runs = 0 /\ silent = FALSE /\ undone = FALSE

Lost == {"C", "Ckill"}
PlansC(n) == n # cr \/ cm
SendsR(n) == (PlansC(n) /\ (n # c \/ HeldMoved)) \/ mr # "none"
SendsZ(n) == SendsR(n) \/ mz # "none"

Deploy(n, stop) ==
  /\ runs < Runs /\ runs' = runs + 1
  /\ stop \in Lost => PlansC(n)
  /\ stop \in {"R", "Rlost"} => SendsR(n)
  /\ stop = "Z" => SendsZ(n)
  /\ c' = IF PlansC(n) THEN n ELSE c
  /\ cr' = IF stop \in Lost THEN cr ELSE n
  /\ cm' = (stop = "C" \/ (stop = "Ckill" /\ cm))
  /\ r' = IF SendsR(n) /\ stop \notin Lost \cup {"R"} THEN n ELSE r
  /\ mr' = IF stop \in Lost \/ ~SendsR(n) THEN mr
           ELSE IF stop \in {"R", "Rlost"} THEN MarkOf(mr) ELSE "none"
  /\ z' = IF SendsZ(n) /\ stop = "no" THEN r' ELSE z
  /\ mz' = IF ~SendsZ(n) THEN mz
           ELSE IF stop = "Z" THEN MarkOf(mz)
           ELSE IF stop = "no" THEN "none" ELSE mz
  /\ before' = cr
  /\ failed' = IF stop \in {"R", "Z"} THEN stop ELSE "no"
  /\ silent' = (stop = "no" /\ (r' # cr' \/ z' # r'))
  /\ undone' = FALSE

Leave(n) ==
  /\ runs < Runs /\ runs' = runs + 1
  /\ n = cr /\ SendsZ(n)
  /\ failed' = "no" /\ silent' = FALSE /\ undone' = FALSE
  /\ UNCHANGED <<c, cr, cm, r, z, mr, mz, before>>

Rollback(back) ==
  /\ failed # "no" /\ failed' = "no"
  /\ c' = IF back THEN before ELSE c
  /\ cr' = c' /\ cm' = FALSE
  /\ mr' = IF failed = "Z" THEN (IF Unreverted THEN "kept" ELSE mr)
           ELSE IF Clear /\ mr = "owed" /\ (back \/ ~RestoreProof) THEN "none" ELSE mr
  /\ undone' = (failed = "R" /\ back)
  /\ UNCHANGED <<r, z, mz, before, runs, silent>>

Stops == {"no", "R", "Rlost", "Z"} \cup Lost
Next ==
  \/ \E n \in Values, stop \in Stops : Deploy(n, stop)
  \/ \E n \in Values : Leave(n)
  \/ \E back \in BOOLEAN : Rollback(back)
Spec == Init /\ [][Next]_vars

\* No deploy ends in success while a reader holds another value than its producer's record.
NeverSilent == ~silent
\* A failed first deploy that was put back leaves the old template nothing to send or name.
RollbackLeavesNothing == runs = 1 /\ undone => mr = "none" /\ mz = "none"
===============================================================================
