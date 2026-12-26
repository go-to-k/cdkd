--------------------------- MODULE CdkdStaleUpdate ---------------------------
(* `cdkd rollback` replaying an older segment's op after a newer segment
   replaced the same resource.  CdkdSegments.tla models replacement ops on
   both sides; this model adds what the older op does to a record that names
   another copy.  Found by a unit-level repro (#9435): the older in-place op
   reverted whatever copy the record named and rewrote the record to the id it
   journaled, so a newer copy the newer segment's rollback held stayed live
   with no record naming it.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/recreated-from.ts
     src/state/s3-state-backend/state-record.ts

   Resource T.  History (Init): copy 1 is the older op's copy.  The older
   segment S1 journals one op on id 1, of kind `kind`: an in-place UPDATE, a
   CREATE, or a replacement whose new copy was 1.  Deploy 2 (`--no-rollback`)
   replaced T, create-first (1 stays live) or delete-first (1 deleted),
   recorded copy 2 and failed: segment S2.  Copy 2 may hold exactly the
   properties S1 wrote (`sameProps`).

   One rollback run replays newest first (replay-completed.ts).  S2's
   replacement op (StepNewer) either reverses (create-first: delete 2, the
   record back on 1; delete-first: re-create the old record as copy 3, delete
   2), holds the new copy (a copy listed in `supersededResources` reads it:
   the record stays on 2; delete-first, its readers are re-pointed, the move
   1 -> 2), or its re-create returns the live copy 2 (a name-idempotent create:
   the record stays on 2).  The run's re-point moves (`noteReversalMove`) gain
   1 -> 3 when the delete-first reversal ran, unless the ids are not movable
   tokens.  Re-create evidence (recreated-from.ts `withRecreatedFrom`: the
   record's `recreatedFrom`, stamped from the create's own result in the same
   state save, so it survives a kill and a re-run) gains 1 -> the created
   copy; CreatedOnly (TRUE on main) refuses a returned id the run already knew
   (the copy it replaces).

   S1's op (StepOlder, classify.ts `classifyRollbackOp`) acts on the record
   only with evidence that the record is its own copy: its own id, or
   re-create evidence for T.  Per arm, the guard on main and its pre-fix form:
     in-place revert: IdEvidence (#9435 `staleInPlaceId`), OwnRanOnly (the
       evidence is re-create evidence, not any move), PropsEvidence (FALSE on
       main: equal properties counted);
     in-place restore-policies (the record holds the previous properties):
       RestoreGuard (TRUE on main; FALSE: acts before the id check);
     CREATE delete / replacement reversal (`withRecreatedId`,
       `recreatedNewCopy`): CreateOwned / ReplaceOwned (TRUE on main; FALSE: a
       move plus equal properties, pre-fix).
   The revert is sent to the record's id (replay-revert.ts `replayRevert`);
   AWS refuses a copy that is not live.  KeepAddressedId (TRUE on main): the
   reverted record keeps the id the revert addressed; FALSE: it takes 1.
     in-place revert keeps the stamp: StampSurvivesRevert (TRUE on main;
       FALSE: the revert drops it, and a still older op loses its evidence);
     replacement done (the record holds its old properties): DoneGuard (TRUE
       on main; FALSE: a third copy is claimed as the old one put back).
     a retained replacement it does not act on: RetainedKeepsJournal (TRUE on
       main: the step fails and keeps the journal; FALSE: the skip pops it).
   Each `-prefix` config turns one guard off and violates.  A copy a reversal
   re-created whose evidence was not recorded is skipped: the safe direction,
   which RevertsOwnedCopy does not require. *)
EXTENDS Naturals

CONSTANTS IdEvidence, KeepAddressedId, PropsEvidence, OwnRanOnly,
          StampSurvivesRevert, DoneGuard, RetainedKeepsJournal,
          RestoreGuard, CreateOwned, ReplaceOwned, CreatedOnly

VARIABLES retained, journalHoldsOld, kind, rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted

vars == <<retained, journalHoldsOld, kind, rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted>>

Ids == 1..3

Init ==
  /\ kind \in {"inplace", "create", "replace"}
  \* A replacement whose old copy was retained: the journal is that copy's only record.
  /\ retained \in IF kind = "replace" THEN BOOLEAN ELSE {FALSE}
  /\ journalHoldsOld = TRUE
  /\ rec = 2
  /\ \E mode \in {"createFirst", "deleteFirst"} :
       live = IF mode = "createFirst" THEN {1, 2} ELSE {2}
  /\ listed = {}
  \* moved[i] / owned[i]: the copy the run's re-point moves / re-create evidence took id i to.
  /\ moved = [i \in Ids |-> 0]
  /\ owned = [i \in Ids |-> 0]
  \* copyOf[i]: the copy whose old record re-created i (0: none).
  /\ copyOf = [i \in Ids |-> 0]
  /\ sameProps \in BOOLEAN
  \* Whether the record holds the older op's previous properties (in place: restore-policies).
  /\ prevProps \in BOOLEAN
  \* The copy the older op acted on (0: none).
  /\ acted = 0
  /\ phase = "newer"
  /\ reverted = FALSE

StepNewer ==
  /\ phase = "newer"
  /\ \/ /\ 1 \in live
        /\ rec' = 1 /\ live' = live \ {2}
        /\ UNCHANGED <<listed, moved, owned, copyOf>>
     \/ /\ 1 \notin live
        /\ rec' = 3 /\ live' = {3}
        /\ owned' = [owned EXCEPT ![1] = 3]
        /\ \/ moved' = [moved EXCEPT ![1] = 3, ![2] = 3]
           \/ moved' = moved
        /\ copyOf' = [copyOf EXCEPT ![3] = 1]
        /\ UNCHANGED listed
     \/ /\ listed' = live \ {2}
        /\ moved' = IF 1 \in live THEN moved ELSE [moved EXCEPT ![1] = 2]
        /\ UNCHANGED <<rec, live, owned, copyOf>>
     \/ /\ 1 \notin live
        /\ moved' = [moved EXCEPT ![1] = 2]
        /\ owned' = IF CreatedOnly THEN owned ELSE [owned EXCEPT ![1] = 2]
        /\ UNCHANGED <<rec, live, listed, copyOf>>
  /\ phase' = "older"
  /\ UNCHANGED <<retained, journalHoldsOld, kind, sameProps, prevProps, acted, reverted>>

\* What the classifier reads as holding the properties the older op wrote.
EqualProps(i) == i = 1 \/ copyOf[i] = 1 \/ (i = 2 /\ sameProps)

InPlaceEvidence ==
  rec = 1
  \/ (IF OwnRanOnly THEN owned[1] ELSE moved[1]) = rec
  \/ (PropsEvidence /\ EqualProps(rec))

\* `withRecreatedId` / `recreatedNewCopy`: before #9435 a move plus equal properties.
CopyEvidence(guarded) ==
  rec = 1 \/ IF guarded THEN owned[1] = rec ELSE (moved[1] = rec /\ EqualProps(rec))

Acts ==
  CASE kind = "inplace" ->
         IF prevProps /\ ~RestoreGuard THEN TRUE ELSE (IdEvidence => InPlaceEvidence)
    [] kind = "create" -> CopyEvidence(CreateOwned)
    [] kind = "replace" -> CopyEvidence(ReplaceOwned)

\* A replacement whose record holds its OLD properties reads as done, a claim on the copy
\* #9417 reads as ownership; DoneGuard (TRUE on main) needs a stamp from the op's old id, and
\* no copy here was re-created from it.
DoneClaim == kind = "replace" /\ prevProps /\ rec # 1 /\ ~DoneGuard

StepOlder ==
  /\ phase = "older"
  /\ IF DoneClaim
       THEN /\ acted' = rec
            /\ UNCHANGED <<rec, reverted, live, owned>>
     ELSE IF Acts /\ rec \in live
       THEN /\ acted' = rec
            /\ reverted' = TRUE
            /\ IF kind = "inplace"
                 THEN /\ rec' = IF KeepAddressedId \/ prevProps THEN rec ELSE 1
                      \* replay-revert.ts `onRecordedCopy` / `withCopyStamp`: the stamp stays.
                      /\ owned' = IF StampSurvivesRevert THEN owned ELSE [owned EXCEPT ![1] = 0]
                      /\ UNCHANGED live
                 \* A CREATE deletes the copy and drops the record; a replacement reversal
                 \* deletes it and re-creates the old copy, modelled as the record's copy gone.
                 ELSE /\ live' = live \ {rec}
                      /\ UNCHANGED <<rec, owned>>
       ELSE UNCHANGED <<acted, rec, reverted, live, owned>>
  \* A skip pops the segment; replay-single.ts fails a retained one instead, keeping it.
  /\ journalHoldsOld' = (journalHoldsOld /\ (reverted' \/ ~retained \/ RetainedKeepsJournal))
  /\ phase' = "done"
  /\ UNCHANGED <<retained, kind, listed, moved, copyOf, sameProps, prevProps>>

Done == phase = "done" /\ UNCHANGED vars

Next == StepNewer \/ StepOlder \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepNewer) /\ WF_vars(StepOlder)

TypeOK == reverted \in BOOLEAN /\ rec \in Ids /\ live \subseteq Ids /\ listed \subseteq Ids /\ acted \in 0..3

\* In place: every live copy is named by the record or listed for the next deploy,
\* and the next deploy never deletes the recorded copy.
NoUntrackedCopy ==
  (phase = "done" /\ kind = "inplace") =>
    (live \subseteq {rec} \cup listed /\ rec \notin listed /\ rec \in live)
\* The older op acts only on the copy it made or one re-created from it: a newer
\* copy has the newer deploy's create-only values and its own policies.
RevertsOwnCopy == acted \in {0, 1} \cup {i \in Ids : copyOf[i] = 1}
\* ...and it does act on a re-created copy whose re-create was recorded.
\* A retained old copy keeps its only record unless the older op re-adopted it.
RetainedTracked == ~retained \/ journalHoldsOld
\* A copy a re-create made keeps its stamp to the end, so a still older op on 1 can own it.
StampKept == (phase = "done" /\ rec \in live /\ copyOf[rec] = 1) => owned[1] = rec
RevertsOwnedCopy ==
  (phase = "done" /\ kind = "inplace" /\ owned[1] # 0 /\ copyOf[owned[1]] = 1 /\ owned[1] = rec) => reverted
=============================================================================
