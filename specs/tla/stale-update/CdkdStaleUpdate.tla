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

   Resource T.  History (Init): deploy 0 created T as copy 1.  Deploy 1
   (`--no-rollback`) updated T in place on 1 and failed: segment S1 journals
   that op with physical id 1.  Deploy 2 (`--no-rollback`) replaced T,
   create-first (1 stays live) or delete-first (1 deleted), recorded copy 2
   and failed: segment S2.

   One rollback run replays newest first (replay-completed.ts).  S2's
   replacement op (StepNewer) either reverses (create-first: delete 2, the
   record back on 1; delete-first: re-create the old record as copy 3, delete
   2, note the move 1 -> 3 unless the ids are not movable tokens,
   revision-readers.ts `noteReversalMove`) or holds the new copy (a copy listed in
   `supersededResources` reads it: the record stays on 2 and, create-first,
   old copy 1 is listed for the next deploy to delete).

   S1's in-place op (StepOlder, classify.ts `classifyRollbackOp`):
     IdEvidence (TRUE on main, #9435 `staleInPlaceId`): the op reverts only a
       record on its own id, on a copy the run's moves took that id to, or,
       with PropsEvidence (TRUE on main), on a copy holding exactly the
       properties the op wrote (copy 3 does, copy 2 holds deploy 2's); else
       skip-mismatch.  FALSE: every such op reverts.
     The revert is sent to the record's id (replay-revert.ts `replayRevert`);
     AWS refuses a copy that is not live and the record is left as it was.
     KeepAddressedId (TRUE on main, #9435 `restoreBase`): the reverted record
       keeps the id the revert addressed.  FALSE: it takes the id the op
       journaled, 1.
   `S-9435-prefix` (both FALSE) is main before #9435; `S-9435-moved-prefix`
   (IdEvidence only) shows the record fix is needed on its own;
   `S-9435-props-prefix` (PropsEvidence FALSE) leaves a re-created copy whose
   move was not noted unreverted. *)
EXTENDS Naturals

CONSTANTS IdEvidence, KeepAddressedId, PropsEvidence

VARIABLES rec, live, listed, moved, copyOf, sentTo, phase, reverted

vars == <<rec, live, listed, moved, copyOf, sentTo, phase, reverted>>

Ids == 1..3

Init ==
  /\ rec = 2
  /\ \E mode \in {"createFirst", "deleteFirst"} :
       live = IF mode = "createFirst" THEN {1, 2} ELSE {2}
  /\ listed = {}
  \* moved[i]: the copy the run's moves took id i to (0: none).
  /\ moved = [i \in Ids |-> 0]
  \* copyOf[i]: the copy whose old record re-created i (0: none).
  /\ copyOf = [i \in Ids |-> 0]
  \* The copy the older op's revert was sent to (0: none).
  /\ sentTo = 0
  /\ phase = "newer"
  \* Whether the older op's revert was applied.
  /\ reverted = FALSE

StepNewer ==
  /\ phase = "newer"
  /\ \/ /\ 1 \in live
        /\ rec' = 1 /\ live' = live \ {2}
        /\ UNCHANGED <<listed, moved, copyOf>>
     \/ /\ 1 \notin live
        /\ rec' = 3 /\ live' = {3}
        /\ \/ moved' = [moved EXCEPT ![1] = 3, ![2] = 3]
           \/ moved' = moved
        /\ copyOf' = [copyOf EXCEPT ![3] = 1]
        /\ UNCHANGED listed
     \/ /\ listed' = live \ {2}
        /\ UNCHANGED <<rec, live, moved, copyOf>>
  /\ phase' = "older"
  /\ UNCHANGED <<sentTo, reverted>>

\* Copies holding the properties the older op wrote: 1, and a re-creation of it.
Forward(i) == i = 1 \/ copyOf[i] = 1

StepOlder ==
  /\ phase = "older"
  /\ LET evidence == rec = 1 \/ moved[1] = rec \/ (PropsEvidence /\ Forward(rec))
     IN IF (IdEvidence => evidence) /\ rec \in live
          THEN /\ sentTo' = rec
               /\ rec' = IF KeepAddressedId THEN rec ELSE 1
               /\ reverted' = TRUE
          ELSE UNCHANGED <<sentTo, rec, reverted>>
  /\ phase' = "done"
  /\ UNCHANGED <<live, listed, moved, copyOf>>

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
\* ...and it does go to that copy while the record names it.
RevertsRecordedOwnCopy == (phase = "done" /\ Forward(rec)) => reverted
=============================================================================
