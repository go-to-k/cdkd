--------------------------- MODULE CdkdStaleUpdate ---------------------------
(* `cdkd rollback` replaying an older segment's in-place UPDATE after a newer
   segment replaced the same resource.  CdkdSegments.tla models replacement
   ops only; this model adds the in-place op it meets.  Found by a unit-level
   repro (#9435): the in-place op reverted whatever copy the record named and
   rewrote the record to the id it journaled, so a newer copy the newer
   segment's rollback held stayed live with no record naming it.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/state/s3-state-backend/rollback-journal.ts

   Resource T.  History (Init): deploy 0 created T as copy 1.  Deploy 1
   (`--no-rollback`) updated T in place on 1 and failed: segment S1 journals
   that op with physical id 1.  Deploy 2 (`--no-rollback`) replaced T,
   create-first (1 stays live) or delete-first (1 deleted), recorded copy 2
   and failed: segment S2.  Copy 2 may hold exactly the properties S1 wrote
   (`sameProps`, e.g. a re-create forced with no property change).

   One rollback run replays newest first (replay-completed.ts).  S2's
   replacement op (StepNewer) either reverses (create-first: delete 2, the
   record back on 1; delete-first: re-create the old record as copy 3, delete
   2) or holds the new copy (a copy listed in `supersededResources` reads it:
   the record stays on 2 and, create-first, old copy 1 is listed for the next
   deploy to delete).  The run's moves (revision-readers.ts
   `noteReversalMove`) gain 1 -> 3 when the delete-first reversal ran, unless
   the ids are not movable tokens, and 1 -> 2 when a delete-first reversal is
   held (its readers are re-pointed onto the copy it keeps).  Only a reversal
   that ran notes the pair as owned (`noteOwnedReversal`, carried as the
   journal's `ownedMoves`).

   S1's in-place op (StepOlder, classify.ts `classifyRollbackOp`):
     IdEvidence (TRUE on main, #9435 `staleInPlaceId`): the op reverts only a
       record on its own id or on a copy evidence ties to it; else
       skip-mismatch.  FALSE: every such op reverts.
     OwnRanOnly (TRUE on main): the evidence is an owned move.  FALSE: any
       move, a held reversal's re-point move included.
     PropsEvidence (FALSE on main): a copy holding exactly the properties the
       op wrote also counts.
     The revert is sent to the record's id (replay-revert.ts `replayRevert`);
     AWS refuses a copy that is not live and the record is left as it was.
     KeepAddressedId (TRUE on main, #9435 `restoreBase`): the reverted record
       keeps the id the revert addressed.  FALSE: it takes the id the op
       journaled, 1.
   `S-9435-prefix` (main before #9435), `S-9435-moved-prefix` (the record fix
   alone missing), `S-9435-evidence-prefix` (the classifier fix alone
   missing), `S-9435-held-prefix` (a held reversal's move counted) and
   `S-9435-props-prefix` (equal properties counted) each violate.  A copy a
   reversal re-created whose move was not noted is skipped: the safe
   direction, which RevertsOwnedCopy does not require. *)
EXTENDS Naturals

CONSTANTS IdEvidence, KeepAddressedId, PropsEvidence, OwnRanOnly

VARIABLES rec, live, listed, moved, owned, copyOf, sameProps, sentTo, phase, reverted

vars == <<rec, live, listed, moved, owned, copyOf, sameProps, sentTo, phase, reverted>>

Ids == 1..3

Init ==
  /\ rec = 2
  /\ \E mode \in {"createFirst", "deleteFirst"} :
       live = IF mode = "createFirst" THEN {1, 2} ELSE {2}
  /\ listed = {}
  \* moved[i] / owned[i]: the copy the run's moves / owned moves took id i to (0: none).
  /\ moved = [i \in Ids |-> 0]
  /\ owned = [i \in Ids |-> 0]
  \* copyOf[i]: the copy whose old record re-created i (0: none).
  /\ copyOf = [i \in Ids |-> 0]
  /\ sameProps \in BOOLEAN
  \* The copy the older op's revert was sent to (0: none).
  /\ sentTo = 0
  /\ phase = "newer"
  \* Whether the older op's revert was applied.
  /\ reverted = FALSE

StepNewer ==
  /\ phase = "newer"
  /\ \/ /\ 1 \in live
        /\ rec' = 1 /\ live' = live \ {2}
        /\ UNCHANGED <<listed, moved, owned, copyOf>>
     \/ /\ 1 \notin live
        /\ rec' = 3 /\ live' = {3}
        /\ \/ /\ moved' = [moved EXCEPT ![1] = 3, ![2] = 3]
              /\ owned' = [owned EXCEPT ![1] = 3]
           \/ UNCHANGED <<moved, owned>>
        /\ copyOf' = [copyOf EXCEPT ![3] = 1]
        /\ UNCHANGED listed
     \/ /\ listed' = live \ {2}
        /\ moved' = IF 1 \in live THEN moved ELSE [moved EXCEPT ![1] = 2]
        /\ UNCHANGED <<rec, live, owned, copyOf>>
  /\ phase' = "older"
  /\ UNCHANGED <<sameProps, sentTo, reverted>>

\* What the classifier reads as holding the properties the older op wrote.
EqualProps(i) == i = 1 \/ copyOf[i] = 1 \/ (i = 2 /\ sameProps)

StepOlder ==
  /\ phase = "older"
  /\ LET evidence == rec = 1
                     \/ (IF OwnRanOnly THEN owned[1] ELSE moved[1]) = rec
                     \/ (PropsEvidence /\ EqualProps(rec))
     IN IF (IdEvidence => evidence) /\ rec \in live
          THEN /\ sentTo' = rec
               /\ rec' = IF KeepAddressedId THEN rec ELSE 1
               /\ reverted' = TRUE
          ELSE UNCHANGED <<sentTo, rec, reverted>>
  /\ phase' = "done"
  /\ UNCHANGED <<live, listed, moved, owned, copyOf, sameProps>>

Done == phase = "done" /\ UNCHANGED vars

Next == StepNewer \/ StepOlder \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepNewer) /\ WF_vars(StepOlder)

TypeOK == reverted \in BOOLEAN /\ rec \in Ids /\ live \subseteq Ids /\ listed \subseteq Ids /\ sentTo \in 0..3

\* Every live copy is named by the record or listed for the next deploy, and
\* the next deploy never deletes the recorded copy.
NoUntrackedCopy ==
  phase = "done" => (live \subseteq {rec} \cup listed /\ rec \notin listed /\ rec \in live)
\* The older op's revert goes only to the copy it updated or one re-created
\* from it: a newer copy has the newer deploy's create-only values.
RevertsOwnCopy == sentTo \in {0, 1} \cup {i \in Ids : copyOf[i] = 1}
\* ...and it does go to a re-created copy whose reversal was noted as owned.
RevertsOwnedCopy == (phase = "done" /\ owned[1] # 0 /\ owned[1] = rec) => reverted
=============================================================================
