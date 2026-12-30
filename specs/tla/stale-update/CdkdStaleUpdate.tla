--------------------------- MODULE CdkdStaleUpdate ---------------------------
(* `cdkd rollback` replaying an older segment's in-place UPDATE after a newer
   segment replaced the same resource.  CdkdSegments.tla models replacement
   ops on both sides; this model adds the older in-place op and what it does
   to a record that names another copy, and S0, an even older op whose
   rollback deletes the copy it takes for its own (a CREATE's delete, or a
   replacement's reversal).  Found by a unit-level repro (#9435): the older in-place op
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
     src/deployment/rollback-executor/replay-single.ts
     src/cli/commands/rollback/replay.ts
     src/deployment/nested-child-journal.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/state/reused-copy-ids.ts
     src/deployment/rollback-executor/named-before.ts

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
   the create's own result) gains 1 -> the created copy; CreatedOnly (TRUE on
   main) refuses a returned id the run already knew (the copy it replaces).
   The run may be killed after S2 (Kill, #9445): its memory is lost, and the
   re-run reads only what the journal kept (`carried`): the evidence saved
   before the state save (`saveRecreatedCopies`) and carried onto S1 by the
   pop (rollback-journal.ts `carryEvidence`) when CarryOnPop (TRUE on main;
   FALSE: lost on the pop).  Before the older op another copy may come under
   id 3 with no held mark (Reuse): a later deploy's op after the kill (a fixed
   name, a same-id replacement, a DELETE then CREATE), or a newer reversal of
   the run re-creating another copy under the reused id: VoidOnReuse (TRUE on main,
   `reused-copy-ids.ts`, `named-before.ts`) voids the evidence for a copy once a
   newer segment's op puts a copy under its id, or another logical id's op
   names it; FALSE: the older op reverts that deploy's copy.  PersistVoid (TRUE on
   main): an in-run void reaches the journal through the pop's own write, which
   carries the run's links and the ids it found unexplained; FALSE: a lost
   evidence write leaves the journal vouching for the reused copy.

   S1's op (StepOlder, classify.ts `classifyRollbackOp`, `staleInPlaceId`) acts
   on the record only with evidence that the record is its own copy: its own
   id, or re-create evidence for T.  Without it the op is refused
   (`refuse-stale-update`, replay-single.ts): a failure, so the segment stays
   journaled and the loop stops (replay.ts; nested-child-journal.ts for a
   child), and S0, an even older CREATE of 1, never runs.  The guards on main
   and their pre-fix forms:
     in-place revert: IdEvidence (#9435 `staleInPlaceId`), OwnRanOnly (the
       evidence is re-create evidence, not any move), PropsEvidence (FALSE on
       main: equal properties counted), JournalEvidence (TRUE on main, #9445
       `staleInPlaceId` reads `recreatedFrom`: the journal's evidence counts;
       FALSE: only this run's memory, so a re-run refuses);
     a newer in-place revert that moved the id: MovedRevertOwns (TRUE on
       main: it notes the move as owned; FALSE: the older op is refused);
     in-place restore-policies (the record holds the previous properties):
       RestoreGuard (TRUE on main; FALSE: acts before the id check);
     a copy S2 left in the record (held, or a re-create that returned it) is
       marked: HeldSkips (TRUE on main, #9446) skips the older op on it and the
       run goes on; FALSE: it is refused and the run stops;
     a refusal stops the run: StopOnRefusal (TRUE on main; FALSE: the
       refused segment is set aside and S0's CREATE acts on the copy the
       record names, through a re-point move);
     S0 (when S1 holds no in-place op, or after S1 acted): CreateRanOnly
       (TRUE on main, #9446 `withRecreatedId` / `recreatedNewCopy` read
       `recreatedFrom`): it takes the record's copy for its own only on
       re-create evidence; FALSE: a re-point move, which a held reversal
       notes, makes it delete the newer deploy's held copy;
   The revert is sent to the record's id (replay-revert.ts `replayRevert`);
   AWS refuses a copy that is not live.  KeepAddressedId (TRUE on main): the
   reverted record keeps the id the revert addressed; FALSE: it takes 1.
   Each `-prefix` config turns one guard off and violates.  A copy a reversal
   re-created whose evidence was not recorded is refused: the safe direction,
   which RevertsOwnedCopy does not require. *)
EXTENDS Naturals

CONSTANTS IdEvidence, KeepAddressedId, PropsEvidence, OwnRanOnly,
          RestoreGuard, CreatedOnly, MovedRevertOwns, StopOnRefusal, CreateRanOnly,
          HeldSkips, JournalEvidence, CarryOnPop, VoidOnReuse, PersistVoid

VARIABLES rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted, refused, oldestActed, inPlace, heldMark,
          carried, killed, reused, savedOwned, inRunReuse

vars == <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps,
          acted, phase, reverted, refused, oldestActed, inPlace, heldMark,
          carried, killed, reused, savedOwned, inRunReuse>>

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
  /\ refused = FALSE
  /\ oldestActed = FALSE
  \* Whether S1 journals the in-place UPDATE (else S0 follows S2 directly).
  /\ inPlace \in BOOLEAN
  \* The copies S2's replay left in the record, marked for the older segments
  \* (revision-readers.ts `leftNewCopies`, carried as `heldCopies`).
  /\ heldMark = {}
  \* carried[i]: the re-create evidence the journal holds for id i, which a re-run reads.
  /\ carried = [i \in Ids |-> 0]
  /\ killed = FALSE
  /\ reused = FALSE
  \* savedOwned: the evidence the run saved before its state save; inRunReuse: Reuse came in the run.
  /\ savedOwned = [i \in Ids |-> 0]
  /\ inRunReuse = FALSE

StepNewer ==
  /\ phase = "newer"
  /\ \/ /\ 1 \in live
        /\ rec' = 1 /\ live' = live \ {2}
        /\ UNCHANGED <<listed, moved, owned, copyOf, heldMark>>
     \/ /\ 1 \notin live
        /\ rec' = 3 /\ live' = {3}
        /\ owned' = [owned EXCEPT ![1] = 3]
        /\ \/ moved' = [moved EXCEPT ![1] = 3, ![2] = 3]
           \/ moved' = moved
        /\ copyOf' = [copyOf EXCEPT ![3] = 1]
        /\ UNCHANGED <<listed, heldMark>>
     \/ /\ listed' = live \ {2}
        /\ moved' = IF 1 \in live THEN moved ELSE [moved EXCEPT ![1] = 2]
        /\ heldMark' = {2}
        /\ UNCHANGED <<rec, live, owned, copyOf>>
     \/ /\ 1 \notin live
        /\ moved' = [moved EXCEPT ![1] = 2]
        /\ owned' = IF CreatedOnly THEN owned ELSE [owned EXCEPT ![1] = 2]
        /\ heldMark' = {2}
        /\ UNCHANGED <<rec, live, listed, copyOf>>
     \* S2 is an in-place update that moved 1 to 2 (a custom resource's new id); its revert keeps
     \* the record on 2. MovedRevertOwns (TRUE on main): replay-revert.ts notes 1 -> 2 as owned.
     \* The id it moved off is left for the replay's moved-id cleanup, which deletes it.
     \/ /\ live' = (live \ {1}) \cup {2}
        /\ copyOf' = [copyOf EXCEPT ![2] = 1]
        /\ owned' = IF MovedRevertOwns THEN [owned EXCEPT ![1] = 2] ELSE owned
        /\ UNCHANGED <<rec, listed, moved, heldMark>>
  /\ phase' = "older"
  /\ savedOwned' = owned'
  /\ UNCHANGED <<sameProps, prevProps, acted, reverted, refused, oldestActed, inPlace, carried,
                 killed, reused, inRunReuse>>

\* Killed after S2's pop: the re-run's memory starts empty, and reads what the pop carried.
Kill ==
  /\ phase = "older" /\ ~killed
  /\ killed' = TRUE
  \* A void of an in-run Reuse reaches the journal only through the pop's own write (PersistVoid,
  \* TRUE on main: the pop carries the run's links and the ids it found unexplained); FALSE: the
  \* journal keeps the evidence saved before the reuse.
  /\ carried' = IF ~CarryOnPop THEN [i \in Ids |-> 0]
                ELSE IF inRunReuse /\ ~PersistVoid THEN savedOwned ELSE owned
  /\ owned' = [i \in Ids |-> 0]
  \* The re-point moves the pop carries as `restoredMoves`.
  /\ UNCHANGED <<rec, live, listed, moved, copyOf, sameProps, prevProps, acted, phase, reverted, refused,
                 oldestActed, inPlace, heldMark, reused, savedOwned, inRunReuse>>

\* Before the older op, another copy comes under id 3, unmarked: a later deploy's op after the
\* kill, or a newer reversal of this run re-creating another copy under the reused id.
Reuse ==
  /\ phase = "older" /\ ~reused /\ rec = 3 /\ (carried[1] = 3 \/ owned[1] = 3)
  /\ reused' = TRUE
  /\ inRunReuse' = ~killed
  /\ copyOf' = [copyOf EXCEPT ![3] = 0]
  /\ carried' = IF VoidOnReuse THEN [carried EXCEPT ![1] = 0] ELSE carried
  /\ owned' = IF VoidOnReuse THEN [owned EXCEPT ![1] = 0] ELSE owned
  /\ UNCHANGED <<rec, live, listed, moved, sameProps, prevProps, acted, phase, reverted,
                 refused, oldestActed, inPlace, heldMark, killed, savedOwned>>

\* What the classifier reads as holding the properties the older op wrote.
EqualProps(i) == i = 1 \/ copyOf[i] = 1 \/ (i = 2 /\ sameProps)

InPlaceEvidence ==
  rec = 1
  \/ (IF OwnRanOnly THEN owned[1] ELSE moved[1]) = rec
  \/ (JournalEvidence /\ carried[1] = rec)
  \/ (PropsEvidence /\ EqualProps(rec))

Acts == IF prevProps /\ ~RestoreGuard THEN TRUE ELSE (IdEvidence => InPlaceEvidence)

\* A copy S2 left marked is the newer deploy's: the older op skips it and the run goes on
\* (classify.ts `skip-mismatch` before `staleInPlaceId`). HeldSkips FALSE: it is refused.
HeldSkip == HeldSkips /\ rec \in heldMark

StepOlder ==
  /\ phase = "older"
  /\ inPlace
  /\ HeldSkip
  /\ phase' = "oldest"
  /\ UNCHANGED <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps, acted, reverted,
                 refused, oldestActed, inPlace, heldMark, carried, killed, reused, savedOwned, inRunReuse>>

StepOlderActs ==
  /\ phase = "older"
  /\ inPlace
  /\ ~HeldSkip
  /\ IF Acts /\ rec \in live
       THEN /\ acted' = rec
            /\ reverted' = TRUE
            /\ rec' = IF KeepAddressedId \/ prevProps THEN rec ELSE 1
       ELSE UNCHANGED <<acted, rec, reverted>>
  \* No evidence: refused, a failure (classify.ts `refuse-stale-update`).
  /\ refused' = ~Acts
  /\ phase' = IF ~Acts /\ StopOnRefusal THEN "done" ELSE "oldest"
  /\ UNCHANGED <<live, listed, moved, owned, copyOf, sameProps, prevProps, oldestActed, inPlace,
                 heldMark, carried, killed, reused, savedOwned, inRunReuse>>

NoInPlace ==
  /\ phase = "older" /\ ~inPlace
  /\ phase' = "oldest"
  /\ UNCHANGED <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps, acted, reverted,
                 refused, oldestActed, inPlace, heldMark, carried, killed, reused, savedOwned, inRunReuse>>

\* S0 takes the record's copy for its own on re-create evidence (CreateRanOnly), else a move.
StepOldest ==
  /\ phase = "oldest"
  /\ oldestActed' = ((rec = 1 \/ (IF CreateRanOnly THEN owned[1] ELSE moved[1]) = rec
                      \/ (CreateRanOnly /\ carried[1] = rec)) /\ rec \in live
                     /\ ~(HeldSkips /\ rec \in heldMark))
  /\ phase' = "done"
  /\ UNCHANGED <<rec, live, listed, moved, owned, copyOf, sameProps, prevProps, acted, reverted,
                 refused, inPlace, heldMark, carried, killed, reused, savedOwned, inRunReuse>>

Done == phase = "done" /\ UNCHANGED vars

Next == StepNewer \/ Kill \/ Reuse \/ StepOlder \/ StepOlderActs \/ NoInPlace \/ StepOldest \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepNewer) /\ WF_vars(StepOlder) /\ WF_vars(StepOlderActs) /\ WF_vars(NoInPlace)
          /\ WF_vars(StepOldest)

TypeOK == reused \in BOOLEAN /\ killed \in BOOLEAN /\ inPlace \in BOOLEAN /\ reverted \in BOOLEAN /\ rec \in Ids /\ live \subseteq Ids /\ listed \subseteq Ids /\ acted \in 0..3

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
  (phase = "done" /\ inPlace /\ owned[1] # 0 /\ copyOf[owned[1]] = 1 /\ owned[1] = rec) => reverted
\* ...and a re-run after a kill reverts it too, on what the journal carried (#9445).
RerunReverts ==
  (phase = "done" /\ inPlace /\ killed /\ rec = 3 /\ copyOf[3] = 1 /\ rec \in live) => reverted
\* After a refusal no older op acts: the run stops with the journal kept.
NoOlderAfterRefusal == ~(refused /\ oldestActed)
\* S0 deletes only its own copy or one a reversal that ran re-created from it (#9446).
OldestOwnCopy == oldestActed => (rec = 1 \/ copyOf[rec] = 1)
\* A copy the newer deploy left marked never stops the run (#9446): the older op skips it.
HeldNoStop == ~(refused /\ rec \in heldMark)
\* The older op reverts a copy this run moved its id to.
RevertsMovedCopy == (phase = "done" /\ inPlace /\ rec \in live /\ copyOf[rec] = 1 /\ moved[1] # rec /\ rec = 2) => reverted
=============================================================================
