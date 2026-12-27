--------------------------- MODULE CdkdStaleUpdate ---------------------------
(* `cdkd rollback` replaying an older segment's in-place UPDATE after a newer
   segment replaced the same resource.  CdkdSegments.tla models replacement
   ops on both sides; this model adds the older in-place op and what it does
   to a record that names another copy.  The replacement and CREATE arms keep
   their own recognition (#9446).  Found by a unit-level repro (#9435): the older in-place op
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
     src/deployment/rollback-executor/plan/failed-ops.ts
     src/state/s3-state-backend/rollback-journal.ts

   Resource T.  History (Init): copy 1 is the older op's copy.  The older
   segment S1 journals an in-place UPDATE on id 1.  Deploy 2 (`--no-rollback`)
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
   tokens.  Re-create evidence (revision-readers.ts `noteRecreatedCopy`, from
   the create's own result, in memory for this run only: a re-run after a
   kill has none, and skips, #9445) gains 1 -> the created copy; CreatedOnly
   (TRUE on main) refuses a returned id the run already knew (the copy it
   replaces).

   S1's op (StepOlder, classify.ts `classifyRollbackOp`, `staleInPlaceId`) acts
   on the record only with evidence that the record is its own copy: its own
   id, or re-create evidence for T.  The guards on main and their pre-fix forms:
     in-place revert: IdEvidence (#9435 `staleInPlaceId`), OwnRanOnly (the
       evidence is re-create evidence, not any move), PropsEvidence (FALSE on
       main: equal properties counted);
     a newer in-place revert that moved the id: MovedRevertOwns (TRUE on
       main: it notes the move as owned; FALSE: the older op skips it);
     a skip taints the resource: TaintGuard (TRUE on main: no older op acts
       on it; FALSE: an older CREATE deletes a copy a skipped restore left);
     in-place restore-policies (the record holds the previous properties):
       RestoreGuard (TRUE on main; FALSE: acts before the id check);
     the taint across runs: TaintPersists (TRUE on main: the pop that removes
       S1 writes it onto S0, rollback-journal.ts `taintedLogicalIds`; FALSE: a
       kill after that pop loses it, and the re-run's S0 acts);
     failed ops: FailedHonoursTaint (TRUE on main: failed-ops.ts
       `classifyFailedOp` skips a tainted id; FALSE: S0 as a failed CREATE on
       the recorded id deletes it under --revert-failed);
     what a taint-kept T reads: KeptReaderHolds (TRUE on main: replay-completed.ts
       `keptCreatesOf` counts a tainted id, so the older reversal of T's
       dependency D holds the copy T reads; FALSE: it deletes it);
   The revert is sent to the record's id (replay-revert.ts `replayRevert`);
   AWS refuses a copy that is not live.  KeepAddressedId (TRUE on main): the
   reverted record keeps the id the revert addressed; FALSE: it takes 1.
   Each `-prefix` config turns one guard off and violates.  A copy a reversal
   re-created whose evidence was not recorded is skipped: the safe direction,
   which RevertsOwnedCopy does not require. *)
EXTENDS Naturals

CONSTANTS IdEvidence, KeepAddressedId, PropsEvidence, OwnRanOnly,
          RestoreGuard, CreatedOnly, MovedRevertOwns, TaintGuard,
          TaintPersists, FailedHonoursTaint, KeptReaderHolds

VARIABLES rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted, olderSkipped, oldestActed, taintSeen,
          oldestKind, depLive

vars == <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted, olderSkipped, oldestActed, taintSeen,
          oldestKind, depLive>>

Ids == 1..3

Init ==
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
  \* S0, an even older segment: a CREATE of copy 1 (`withRecreatedId` reads a re-point move).
  /\ olderSkipped = FALSE
  /\ oldestActed = FALSE
  \* The taint the replaying run holds (olderSkipped is the history: a kill does not undo it).
  /\ taintSeen = FALSE
  \* S0's op: the CREATE, or a failed CREATE journaled on the id the record names.
  /\ oldestKind \in {"create", "failed"}
  \* D's copy that T's record reads.
  /\ depLive = TRUE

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
     \* S2 is an in-place update that moved 1 to 2 (a custom resource's new id); its revert keeps
     \* the record on 2. MovedRevertOwns (TRUE on main): replay-revert.ts notes 1 -> 2 as owned.
     \* The id it moved off is left for the replay's moved-id cleanup, which deletes it.
     \/ /\ live' = (live \ {1}) \cup {2}
        /\ copyOf' = [copyOf EXCEPT ![2] = 1]
        /\ owned' = IF MovedRevertOwns THEN [owned EXCEPT ![1] = 2] ELSE owned
        /\ UNCHANGED <<rec, listed, moved>>
  /\ phase' = "older"
  /\ UNCHANGED <<sameProps, prevProps, acted, reverted, olderSkipped, oldestActed, taintSeen,
                 oldestKind, depLive>>

\* What the classifier reads as holding the properties the older op wrote.
EqualProps(i) == i = 1 \/ copyOf[i] = 1 \/ (i = 2 /\ sameProps)

InPlaceEvidence ==
  rec = 1
  \/ (IF OwnRanOnly THEN owned[1] ELSE moved[1]) = rec
  \/ (PropsEvidence /\ EqualProps(rec))

Acts == IF prevProps /\ ~RestoreGuard THEN TRUE ELSE (IdEvidence => InPlaceEvidence)

StepOlder ==
  /\ phase = "older"
  /\ IF Acts /\ rec \in live
       THEN /\ acted' = rec
            /\ reverted' = TRUE
            /\ rec' = IF KeepAddressedId \/ prevProps THEN rec ELSE 1
       ELSE UNCHANGED <<acted, rec, reverted>>
  /\ olderSkipped' = ~(Acts /\ rec \in live)
  /\ taintSeen' = ~(Acts /\ rec \in live)
  /\ phase' = "oldest"
  /\ UNCHANGED <<live, listed, moved, owned, copyOf, sameProps, prevProps, oldestActed,
                 oldestKind, depLive>>

\* A kill right after S1's pop: the re-run starts at S0 with the persisted moves and taint only.
Kill ==
  /\ phase = "oldest"
  /\ owned' = [i \in Ids |-> 0]
  /\ taintSeen' = (TaintPersists /\ taintSeen)
  /\ phase' = "rerun"
  /\ UNCHANGED <<rec, live, listed, moved, copyOf, sameProps, prevProps, acted, reverted,
                 olderSkipped, oldestActed, oldestKind, depLive>>

\* S0's CREATE reads the copy through a re-point move, as main does; TaintGuard (TRUE on main):
\* once the older op was skipped, no older op acts on the resource (replay-single.ts `taint`).
StepOldest ==
  /\ phase \in {"oldest", "rerun"}
  /\ oldestActed' =
       IF oldestKind = "create"
         THEN (rec = 1 \/ moved[1] = rec) /\ rec \in live /\ ~(TaintGuard /\ taintSeen)
         ELSE rec \in live /\ ~(FailedHonoursTaint /\ taintSeen)
  /\ phase' = "dep"
  /\ UNCHANGED <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps, acted, reverted,
                 olderSkipped, taintSeen, oldestKind, depLive>>

\* An even older reversal of T's dependency D: it deletes the copy T reads unless a kept T holds it.
StepDep ==
  /\ phase = "dep"
  /\ depLive' = (~oldestActed /\ (taintSeen => KeptReaderHolds))
  /\ phase' = "done"
  /\ UNCHANGED <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps, acted, reverted,
                 olderSkipped, oldestActed, taintSeen, oldestKind>>

Done == phase = "done" /\ UNCHANGED vars

Next == StepNewer \/ StepOlder \/ Kill \/ StepOldest \/ StepDep \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepNewer) /\ WF_vars(StepOlder) /\ WF_vars(StepOldest)
          /\ WF_vars(StepDep)

\* The persist witness restricts S0 to the CREATE: its trace is a held delete-first S2, a kill after S1's pop.
OldestIsCreate == oldestKind = "create"

TypeOK == reverted \in BOOLEAN /\ rec \in Ids /\ live \subseteq Ids /\ listed \subseteq Ids /\ acted \in 0..3

\* Every live copy is named by the record or listed for the next deploy,
\* and the next deploy never deletes the recorded copy.
NoUntrackedCopy ==
  phase = "done" =>
    (live \subseteq {rec} \cup listed /\ rec \notin listed /\ rec \in live)
\* The older op acts only on the copy it made or one re-created from it: a newer
\* copy has the newer deploy's create-only values and its own policies.
RevertsOwnCopy == acted \in {0, 1} \cup {i \in Ids : copyOf[i] = 1}
\* ...and it does act on a re-created copy whose re-create was recorded.
RevertsOwnedCopy ==
  (phase = "done" /\ owned[1] # 0 /\ copyOf[owned[1]] = 1 /\ owned[1] = rec) => reverted
\* An older op never acts on a resource a newer op was skipped on, in this run or a re-run.
TaintKept == ~(olderSkipped /\ oldestActed)
\* A T the rollback keeps keeps what it reads.
ReadsKept == (phase = "done" /\ ~oldestActed) => depLive
\* The older op reverts a copy this run moved its id to.
RevertsMovedCopy == (phase = "done" /\ rec \in live /\ copyOf[rec] = 1 /\ moved[1] # rec /\ rec = 2) => reverted
=============================================================================
