--------------------------- MODULE CdkdKeptCreates ---------------------------
(* `cdkd rollback` over two kept journal segments, where the newer segment's
   deploy wrote T, whose record depends on A, and an older segment's deploy
   replaced A.  Found in review of #9398: #9400 -- the older segment's replay
   knew nothing of what the newer one left in state, so its delete-first
   reversal deleted the copy of A that T, left on the newer deploy's copy,
   still reads.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/newer-readers-preflight.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/state/s3-state-backend/shared.ts
     src/deployment/nested-child-journal.ts
     src/state/newer-ids.ts
     src/deployment/rollback-executor/restored-records.ts

   One carried set, and a check before the older segment runs: every pop or
   drop of a segment writes its op ids onto the next older segment in the same
   journal write (shared.ts `carrySupersededIds`), and beside them those whose
   record its rollback proved it put back (`restoredRecords`: the properties
   and dependencies from before that deploy, on the same copy, restored-records.ts `restoredByReplay`), which the check
   leaves out (newer-ids.ts).  Before any op of a segment
   runs, the ids in that set still in state that no op of the segment leaves
   as the older deploy left them (a revert, restore-policies or already-done
   verdict; not a revert reading an --orphan id, which a held reader keeps on
   the newer copy) are walked
   through their records' dependencies, continuing only through other such
   records; if an edge reaches an id this segment's rollback acts on at all
   (any verdict that changes AWS -- not a skip, an orphan or a refusal, which
   raises its own error: a revert changes what a reader reads as surely as a
   delete; verdicts read as the run reads them), the segment is
   refused: nothing runs, the journal is kept, and the run stops
   (newer-readers-preflight.ts `newerReaderHit`, called by
   rollback/replay.ts and nested-child-journal.ts).  The model's T has no op
   in S1, so no verdict owns it.

   History (Init): S1 (older) holds A's op, whose verdict is a delete-first
   reversal, an in-place revert, or a non-act (a skip, orphan or refusal); S2 (newer) holds T's op,
   an update or a replacement (tKind).  T and A
   are live and in state, A as the newer deploy left it (aIntact).

     StepT    S2's replay of T: leaves T on its deploy's copy (kept for a
              listed copy, or skipped), restores it to a record that still
              depends on A, or deletes T.  A replacement may also put its
              record back on the old copy while its new copy stays live
              (tRecordBack: kept for a reader, or its delete not landed); T
              then still reads A.  A re-run of S2 finds T as the first pass
              left it.
     PopS2    the pop, carrying S2's op ids onto S1 when Carry (main), and
              T as put back when Proven (main) and StepT did not leave it;
              a replacement only when ProveReplaced (main), and only on its
              journaled reversal fact that the new copy's delete landed
              (DeleteLanded, main), never on its record alone.
     StepA    S1: the check, then A's op (a reversal or revert changes A).  Chain: T reads M, another
              record a newer deploy wrote and S1 leaves, and M reads A; the
              walk follows M's dependencies when Closure (main).
     Rewrite  between two runs an import, or an older cdkd that knows no
              proofs, writes T again.  The saved proof is a digest of the
              record put back; the check takes it only while the record still
              has that digest (Checked, main; newer-ids.ts `stillRestored`).
   A Ctrl-C may land between any two steps (MaxInterrupts); a re-run reads
   only the journal.

   Witnesses: Carry = FALSE (`K-prefix`), main before #9400: S1 was told
   nothing and changed the A T reads; Closure = FALSE (`K-chain-prefix`):
   only T's direct dependencies were checked, so A was changed under the copy
   T reaches through the newer M; Proven = FALSE (`K-restored-prefix`), main
   before #9601: a T put back whole still refused S1, on every re-run;
   ProveReplaced = FALSE (`K-replaced-prefix`), main before #9767: the same
   for a replacement of T whose reversal re-adopted its old copy and deleted
   the new one; DeleteLanded = FALSE (`K-record-only`), a rejected design of
   #9767: a replacement proven by its record while its new copy is live;
   Checked = FALSE (`K-stale-proof`), a design never shipped: a bare mark that T
   was put back outlives the next write of T. *)
EXTENDS Naturals

CONSTANTS Carry, MaxInterrupts, Chain, Closure, Proven, Checked, ProveReplaced, DeleteLanded

VARIABLES aAct, tKind, tInState, tLeft, tRecordBack, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase

vars == <<aAct, tKind, tInState, tLeft, tRecordBack, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase>>

Init ==
  /\ aAct \in {"reverse", "revert", "skip"}
  /\ tKind \in {"update", "replace"}
  /\ tInState = TRUE /\ tLeft = TRUE /\ tRecordBack = FALSE /\ aIntact = TRUE /\ refused = FALSE
  /\ segs = 2 /\ s1Carried = {} /\ s1Restored = {}
  /\ failed = FALSE /\ interrupts = 0 /\ phase = "T"

StepT ==
  /\ ~failed /\ segs = 2 /\ phase = "T"
  /\ \/ UNCHANGED <<tInState, tLeft, tRecordBack>>
     \/ tLeft /\ tLeft' = FALSE /\ tRecordBack' = TRUE /\ UNCHANGED tInState
     \/ tLeft /\ tLeft' = FALSE /\ tInState' = FALSE /\ UNCHANGED tRecordBack
     \/ tKind = "replace" /\ tLeft /\ tRecordBack' = TRUE /\ UNCHANGED <<tInState, tLeft>>
  /\ phase' = "pop"
  /\ UNCHANGED <<aAct, tKind, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts>>

PopS2 ==
  /\ ~failed /\ segs = 2 /\ phase = "pop"
  /\ segs' = 1
  /\ s1Carried' = IF Carry THEN {"T"} ELSE {}
  \* The proof reads the record (tRecordBack), and for a replacement the reversal fact (~tLeft).
  /\ s1Restored' =
       IF Proven /\ tInState /\ tRecordBack
          /\ ((tKind = "update" /\ ~tLeft)
              \/ (tKind = "replace" /\ ProveReplaced /\ (~tLeft \/ ~DeleteLanded)))
       THEN {"T"} ELSE {}
  /\ phase' = "A"
  /\ UNCHANGED <<aAct, tKind, tInState, tLeft, tRecordBack, aIntact, refused, failed, interrupts>>

\* The proofs the check takes: Checked, only while the record is the one put back.
trusted == IF Checked /\ ~tRecordBack THEN {} ELSE s1Restored

\* The check before S1 runs, then A's reversal.  A refusal changes nothing and
\* keeps S1; a re-run refuses again, and `cdkd deploy` is the way out.
StepA ==
  /\ ~failed /\ ~refused /\ segs = 1 /\ phase = "A"
  /\ LET hit == aAct # "skip" /\ tInState /\ "T" \in s1Carried \ trusted /\ (~Chain \/ Closure)
     IN IF hit
          THEN /\ refused' = TRUE /\ UNCHANGED <<aIntact, segs>>
          ELSE /\ aIntact' = (aIntact /\ aAct = "skip") /\ segs' = 0 /\ UNCHANGED refused
  /\ UNCHANGED <<aAct, tKind, tInState, tLeft, tRecordBack, s1Carried, s1Restored, failed, interrupts, phase>>

Interrupt ==
  /\ ~failed /\ ~refused /\ segs > 0 /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<aAct, tKind, tInState, tLeft, tRecordBack, aIntact, refused, segs, s1Carried, s1Restored, phase>>

Rerun ==
  /\ failed /\ segs > 0
  /\ failed' = FALSE
  /\ phase' = IF segs = 2 THEN "T" ELSE "A"
  /\ UNCHANGED <<aAct, tKind, tInState, tLeft, tRecordBack, aIntact, refused, segs, s1Carried, s1Restored, interrupts>>

\* Between two runs T is written again without a segment of its own, reading A's copy.
Rewrite ==
  /\ failed /\ segs = 1 /\ tInState /\ ~tLeft
  /\ tLeft' = TRUE /\ tRecordBack' = FALSE
  /\ UNCHANGED <<aAct, tKind, tInState, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase>>

Done == (segs = 0 \/ refused) /\ UNCHANGED vars

Next == StepT \/ PopS2 \/ StepA \/ Interrupt \/ Rerun \/ Rewrite \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepT) /\ WF_vars(PopS2) /\ WF_vars(StepA) /\ WF_vars(Rerun)

TypeOK ==
  /\ aAct \in {"reverse", "revert", "skip"} /\ tKind \in {"update", "replace"} /\ tRecordBack \in BOOLEAN /\ tInState \in BOOLEAN /\ tLeft \in BOOLEAN /\ aIntact \in BOOLEAN /\ refused \in BOOLEAN
  /\ segs \in 0..2 /\ s1Carried \subseteq {"T"} /\ s1Restored \subseteq {"T"} /\ failed \in BOOLEAN

\* NoDeleteReadByNewer (#9400): the rollback never changes what a record a newer
\* segment's rollback left on its deploy's copy reaches.
NoDeleteReadByNewer == tInState /\ tLeft => aIntact
\* The carried ids cover every record the newer replay did not restore.
CarriedCoversLeft == segs < 2 /\ phase # "pop" /\ tInState /\ tLeft => "T" \in s1Carried \ trusted
\* A refusal only where a newer record is left on its deploy's copy (#9601) and A is acted on.
RefusesOnlyForLeft == refused => tInState /\ tLeft /\ aAct # "skip"
Converges == <>(segs = 0 \/ refused)
=============================================================================
