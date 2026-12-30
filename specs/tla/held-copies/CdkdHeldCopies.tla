--------------------------- MODULE CdkdHeldCopies ---------------------------
(* `cdkd rollback` over journal segments that replace or create one resource
   R whose physical ids RECUR across generations (a fixed name, or an id
   composed of a parent's id: an EC2 route is `<route table>|<destination>`),
   while a newer segment's reversal is HELD (a copy the rollback keeps still
   reads its new copy).  Found by the cross-provider reviews of #9446: an
   older segment's CREATE or replacement took the held copy for its own,
   through re-create evidence naming its id or by the id itself, and deleted
   it.  CdkdSegments.tla covers re-run convergence with unique ids; this model
   adds recurring ids, the held copy and the journal fields carrying both.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/state/reused-copy-ids.ts
     src/deployment/rollback-executor/named-before.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/types/rollback-journal.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/preview.ts
     src/deployment/nested-child-journal.ts
     src/deployment/deploy-engine/execute/rollback-step-save.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/cli/commands/rollback/preview-holds.ts
     src/deployment/rollback-executor/plan/new-copy-readers.ts

   A COPY is a token; `idOf` is its physical id, which two tokens may share
   (ids recur).  The classifier sees ids, never tokens.  The record names one
   token (`rec`); `protected` is the copy a held reversal keeps (its reader is
   a listed copy outside the journal).

   One run replays the newest segment first (replay.ts).  Its op, by the
   record's id (classify.ts `classifyRollbackOp`, `withRecreatedId`):
     CREATE:  the record is its copy by id, or by re-create evidence from its
              id: delete it; else skip.
     replace: held (the scenario's newest op): skip, and HeldMarks (TRUE on
              main since #9446) notes the held copy's id; a delete-first
              same-id replacement reverses unless the record holds its old
              properties (`sameIdReversalDone`); a record on its new id, or
              re-created from it: reverse (delete it, re-create its old record
              as a new token, noting evidence old id -> new id); on its old
              id, or re-created from it: done; else skip.
   An id a held mark names is no op's own copy (`Guarded`): every arm skips
   it.  The marks and the evidence are saved on the replayed segment before
   the step's state save (revision-readers.ts `recreatedCopiesSaver`), so the
   pop or drop (rollback-journal.ts `popRollbackJournalSegment`,
   `dropRollbackJournalSegments`) carries both onto the older segment, and a
   re-run after an interrupt loads them back with the segment
   (`loadSegmentMoves`).

   A mark is written when an op leaves the record on a copy of its generation:
   an op not undone (held, kept, left behind an unrestored dependency,
   skipped) marks the copy the record holds, even one an earlier rollback
   re-created from its new copy (MarkForwardOnly, FALSE on main, marks only
   its own new id: the `S-9446-forwardonly-prefix` witness); an op undone
   marks its new id only where the record still holds it under a changed id,
   since a same-id reversal leaves that id on the re-created old copy; MarkByIdOnly
   (FALSE on main) marks by id alone, the `S-9446-overmark-prefix` witness:
   the older CREATE then never deletes the copy the same-id reversal put back.
   SaveHeld (TRUE on main): the marks are saved with the segment, not only
   held in memory; the `S-9446-memory-prefix` witness loses them to an
   interrupt after the held segment's pop.  The round-one design (Heuristic,
   FALSE on main): no marks; instead a newer
   segment's new id the record still holds guards older ops IN MEMORY, a
   same-id op names none, and a pop strips from the older segment's evidence
   only links to the removed segment's own new ids.  `-prefix` witnesses:
     S-9446-reuse-prefix   ids B -> C -> B, the newest held, interrupted after
                           its pop: the re-run's oldest CREATE deletes it.
     S-9446-sameid-prefix  a held delete-first same-id replacement: the older
                           CREATE deletes it, no interrupt needed.
     S-9446-preview-prefix the plan of a nested child whose newer parent run
                           popped before an interrupt (its child segment is
                           not replayed) does not load that segment, and
                           previews a skip where the run deletes.
     S-9446-stale-prefix   the plan of a nested child reads the outcome an
                           interrupted replay saved on a newer segment it
                           plans itself: it previews a skip where the
                           re-replay reverses and the older CREATE deletes.
     S-9446-runtime-prefix the plan guesses a hold the run decides only when it
                           meets the copy: where the run does not hold it, the
                           plan hides the older CREATE's delete.
     S-9446-planheld-prefix the plan does not predict a newer reversal a listed
                           copy holds, nor mark what it leaves: it plans the
                           older CREATE's delete where the run skips.
     S-9446-orphan-prefix  `cdkd rollback` of a nested child drops an orphaned
                           segment in memory without the carry the on-disk
                           drop makes: the older CREATE deletes the held copy.
     S-9446-target-prefix  the automatic rollback saves on the journal's
                           newest segment, not its own by timestamp: after
                           another writer's append the evidence lands there.
   VoidOnReuse (TRUE on main, #9445, reused-copy-ids.ts `voidReusedEvidence`,
   named-before.ts): an id a newer segment's op puts a copy under voids the
   evidence for that copy, at the load (`Before`), on the pop or drop (`Carry`,
   `Remove`) and for this run's re-creates (`addRe`); evidence follows multi-hop
   lineage (`recreatedLineageHas`).  VoidNamesPrior (FALSE on main) also voids on
   an op's old id: the `S-9445-chain-prefix` witness, where a newer replacement
   of the re-created copy voids the older CREATE's evidence and its re-created
   copy is left.
   Scenario "named" (ids recur, nothing held), "unique" (#7746) and "chain"
   must still converge. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Scenario, HeldMarks, SaveHeld, MarkByIdOnly, MarkForwardOnly, Heuristic, PreviewLoadsNewer, PreviewPlannedFirst,
          SaveByTimestamp, DropCarries, PreviewMarksPlanned, PreviewGuessesRuntime,
          VoidOnReuse, VoidNamesPrior, MaxRuns, MaxInterrupts

VARIABLES segs, rec, idOf, live, nextTok, protected, ev, held, newer,
          runs, failed, interrupts, phase, previewAct, ranAct, savedOn, gone

vars == <<segs, rec, idOf, live, nextTok, protected, ev, held, newer,
          runs, failed, interrupts, phase, previewAct, ranAct, savedOn, gone>>

Toks == 1..9
Ids == 1..6
None == 0

\* own: the run's own segment; child: a nested child's segment of a newer
\* parent run that this run does not replay (its parent popped).
\* tok: the copy a same-id op made (its properties tell it from the old copy).
\* rt: whether the run decides the hold only when it meets the copy (an AWS read, a moved-id
\* cleanup's timing); the plan cannot know it.
\* lm: what an earlier, interrupted replay of the segment left (`leftCopies`): a
\* replay of it replaces it, and its pop marks it on the older segment.
Seg(k, o, n, r, same, h) ==
  [kind |-> k, oldId |-> o, newId |-> n, reId |-> r, same |-> same,
   hold |-> h, re |-> {}, hm |-> {}, lm |-> {}, own |-> TRUE, child |-> FALSE, tok |-> 0,
   rt |-> FALSE]

Init ==
  /\ runs = 1 /\ failed = FALSE /\ interrupts = 0
  /\ ev = {} /\ held = {} /\ newer = {} /\ previewAct = "" /\ ranAct = ""
  /\ savedOn = {} /\ gone = {}
  /\ CASE Scenario = "reuse" ->
          \* S0 created A (1); an earlier rollback re-created it as B (2), its
          \* evidence carried onto S0; S1 replaced B -> C (3) delete-first; S2
          \* replaced C -> B (a new copy reusing id B), held for a reader.
          /\ segs = << [Seg("create", 0, 1, 0, FALSE, FALSE) EXCEPT !.re = {<<1, 2>>}],
                       Seg("replace", 2, 3, 5, FALSE, FALSE),
                       Seg("replace", 3, 2, 6, FALSE, TRUE) >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 2 ELSE IF t = 3 THEN 3
                                    ELSE IF t = 4 THEN 2 ELSE 0]
          /\ live = {4} /\ rec = 4 /\ protected = 4 /\ nextTok = 5
          /\ phase = "run"
       [] Scenario = "sameid" ->
          \* S0 created X (1); S1 replaced it delete-first under the same id,
          \* held for a reader.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       Seg("replace", 1, 1, 1, TRUE, TRUE) >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = 2 /\ nextTok = 3
          /\ phase = "run"
       [] Scenario = "reuseheld" ->
          \* S0 created A (1); S1 replaced it with C (3), whose record an earlier rollback
          \* re-created as B (2) and saved (C -> B); S1's reversal is held for a reader while
          \* the record holds B; S0 carries A -> B (an even earlier re-create).
          /\ segs = << [Seg("create", 0, 1, 0, FALSE, FALSE) EXCEPT !.re = {<<1, 2>>}],
                       [Seg("replace", 1, 3, 5, FALSE, TRUE) EXCEPT !.re = {<<3, 2>>}] >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 3 ELSE IF t = 3 THEN 2 ELSE 0]
          /\ live = {3} /\ rec = 3 /\ protected = 3 /\ nextTok = 4
          /\ phase = "run"
       [] Scenario = "sameidrev" ->
          \* As "sameid", but nothing holds the new copy: its reversal runs.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       [Seg("replace", 1, 1, 1, TRUE, FALSE) EXCEPT !.tok = 2] >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = None /\ nextTok = 3
          /\ phase = "run"
       [] Scenario = "named" ->
          \* A fixed name: 1 -> 3 -> 1 -> 3, nothing held; each re-create
          \* returns the old record's own name.
          /\ segs = << Seg("replace", 1, 3, 1, FALSE, FALSE),
                       Seg("replace", 3, 1, 3, FALSE, FALSE),
                       Seg("replace", 1, 3, 1, FALSE, FALSE) >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 3} THEN 1 ELSE IF t \in {2, 4} THEN 3 ELSE 0]
          /\ live = {4} /\ rec = 4 /\ protected = None /\ nextTok = 5
          /\ phase = "run"
       [] Scenario = "chain" ->
          \* An earlier rollback re-created A's copy 1 as 2 (saved on S0); a newer
          \* deploy replaced 2 with 3 (#9445, review round 2).
          /\ segs = << [Seg("create", 0, 1, 0, FALSE, FALSE) EXCEPT !.re = {<<1, 2>>}],
                       Seg("replace", 2, 3, 5, FALSE, FALSE) >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 2 ELSE IF t = 3 THEN 3 ELSE 0]
          /\ live = {3} /\ rec = 3 /\ protected = None /\ nextTok = 4
          /\ phase = "run"
       [] Scenario = "unique" ->
          \* #7746: 1 -> 2 -> 3 under AWS-minted ids, nothing held.
          /\ segs = << Seg("replace", 1, 2, 4, FALSE, FALSE),
                       Seg("replace", 2, 3, 5, FALSE, FALSE) >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 2 ELSE IF t = 3 THEN 3 ELSE 0]
          /\ live = {3} /\ rec = 3 /\ protected = None /\ nextTok = 4
          /\ phase = "run"
       [] Scenario = "preview" ->
          \* A nested child: S0 (this parent run) created A (1); S1, a newer
          \* parent run's child segment, re-created it as B (2) and saved the
          \* evidence before the parent popped and the run was interrupted.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       [Seg("replace", 0, 0, 0, FALSE, FALSE) EXCEPT !.re = {<<1, 2>>}, !.child = TRUE] >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 2 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = None /\ nextTok = 3
          /\ phase = "preview"
       [] Scenario = "stale" ->
          \* A nested child: S0 created X (1); S1, a newer parent run's segment the
          \* plan and the run both replay, replaced X under the same id; an earlier
          \* replay of S1, interrupted while a reader held it, saved X as left.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       [Seg("replace", 1, 1, 1, TRUE, FALSE) EXCEPT !.tok = 2, !.lm = {1}] >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = None /\ nextTok = 3
          /\ phase = "preview"
       [] Scenario = "planheld" ->
          \* As "sameid", planned first: the plan of S1's held reversal (a listed copy
          \* reads its new copy) and then of S0's CREATE.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       Seg("replace", 1, 1, 1, TRUE, TRUE) >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = 2 /\ nextTok = 3
          /\ phase = "preview"
       [] Scenario = "runtime" ->
          \* As "planheld", but whether a listed copy holds S1's reversal is decided only when
          \* the run meets it.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       [Seg("replace", 1, 1, 1, TRUE, FALSE) EXCEPT !.tok = 2, !.rt = TRUE] >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = None /\ nextTok = 3
          /\ phase = "preview"
       [] Scenario = "orphan" ->
          \* `cdkd rollback` of a nested child: S1, the segment of a parent run that
          \* popped before an interrupt, saved X (its held same-id copy, 2) as left;
          \* the run drops S1 as orphaned before S0's CREATE of X runs.
          /\ segs = << Seg("create", 0, 1, 0, FALSE, FALSE),
                       [Seg("replace", 1, 1, 1, TRUE, FALSE) EXCEPT !.lm = {1}, !.child = TRUE] >>
          /\ idOf = [t \in Toks |-> IF t \in {1, 2} THEN 1 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = 2 /\ nextTok = 3
          /\ phase = "drop"
       [] Scenario = "target" ->
          \* The automatic rollback's own segment (newest at its start) reverses
          \* R; another writer appends a segment between its steps.
          /\ segs = << Seg("replace", 1, 2, 4, FALSE, FALSE) >>
          /\ idOf = [t \in Toks |-> IF t = 1 THEN 1 ELSE IF t = 2 THEN 2 ELSE 0]
          /\ live = {2} /\ rec = 2 /\ protected = None /\ nextTok = 3
          /\ phase = "run"

RecId == IF rec = None THEN 0 ELSE idOf[rec]

\* The segment a step replays: the newest the run replays (a child segment of
\* a newer parent run is loaded, never replayed).
Replayed == {i \in 1..Len(segs) : ~segs[i].child /\ segs[i].own}
Cur == IF Replayed = {} THEN 0 ELSE CHOOSE i \in Replayed : \A j \in Replayed : j <= i

\* What the step loads: this segment's saved fields, and every newer child
\* segment's (revision-readers.ts `loadNewerSegmentMoves`).
Loaded(i) == {i} \cup {j \in 1..Len(segs) : j > i /\ segs[j].child}
\* The ids a segment's op puts a copy under void the evidence for them (#9445, `reused-copy-ids.ts`):
\* an op on the copy itself (its old id here) voids nothing unless VoidNamesPrior.
Names(s) == IF VoidOnReuse THEN ({s.newId} \cup (IF VoidNamesPrior THEN {s.oldId} ELSE {})) \ {0} ELSE {}
Before(j) == gone \cup UNION {Names(segs[k]) : k \in {m \in 1..Len(segs) : m > j}}
EvNow(i) == ev \cup UNION {{l \in segs[j].re : l[2] \notin Before(j)} : j \in Loaded(i)}
HeldNow(i) == held \cup UNION {segs[j].hm : j \in Loaded(i)}

Guarded(hs, id) == (HeldMarks /\ id \in hs) \/ (Heuristic /\ id \in newer)
Lineage(evs, hs, f, t) == (<<f, t>> \in evs \/ \E m \in Ids : <<f, m>> \in evs /\ <<m, t>> \in evs) /\ ~Guarded(hs, t)

Act(i, evs, hs) ==
  LET s == segs[i] IN
  IF s.kind = "create"
    THEN IF rec # None /\ ~Guarded(hs, RecId) /\ (RecId = s.newId \/ Lineage(evs, hs, s.newId, RecId))
           THEN "delete" ELSE "skip"
  ELSE IF s.hold THEN "held"
  ELSE IF rec = None \/ Guarded(hs, RecId) THEN "skip"
  ELSE IF s.same THEN (IF rec = s.tok THEN "reverse" ELSE "done")
  ELSE IF RecId = s.newId \/ Lineage(evs, hs, s.newId, RecId) THEN "reverse"
  ELSE IF RecId = s.oldId \/ Lineage(evs, hs, s.oldId, RecId) THEN "done"
  ELSE "skip"

\* What the plan reads of a newer segment it planned itself: nothing
\* (revision-readers.ts `loadNewerSegmentMoves`, `plannedEarlier`), not the
\* outcome an earlier replay saved, which the run's replay replaces.
PlannedLeft == IF PreviewPlannedFirst THEN {}
               ELSE UNION {segs[j].lm : j \in {k \in 2..Len(segs) : ~segs[k].child}}

\* What the plan's own newer held reversals leave (preview.ts `planHolds`, `markPlannedLeft`):
\* the record's copy, as the run's marks do.
PlannedHeld == IF PreviewMarksPlanned
                 THEN UNION {IF (segs[j].hold \/ (segs[j].rt /\ PreviewGuessesRuntime))
                                /\ ~segs[j].child THEN {RecId} ELSE {} : j \in 2..Len(segs)}
                 ELSE {}

\* The plan of a nested child (preview.ts `previewNestedChildRevert`).
Preview ==
  /\ phase = "preview"
  /\ previewAct' = Act(1, IF PreviewLoadsNewer THEN EvNow(1) ELSE ev \cup segs[1].re,
                        HeldNow(1) \cup PlannedLeft \cup PlannedHeld)
  /\ phase' = "run"
  /\ UNCHANGED <<segs, rec, idOf, live, nextTok, protected, ev, held, newer, runs, failed,
                 interrupts, ranAct, savedOn, gone>>

\* Where a save lands: the replayed segment (by timestamp), or the newest.
Target(i) == IF SaveByTimestamp THEN i ELSE Len(segs)

Save(ss, i, addRe, addHm) ==
  [ss EXCEPT ![Target(i)].re = @ \cup addRe, ![Target(i)].hm = @ \cup addHm]

\* The older segment takes the removed one's saved fields.  Heuristic: links to
\* the removed segment's own new id leave the older segment's evidence; the void
\* drops the older segment's links to an id the removed one names.
Carry(older, s) ==
  [older EXCEPT
     !.re = {l \in (IF Heuristic /\ ~s.same THEN {l \in @ : l[2] # s.newId} ELSE @) : l[2] \notin Names(s)} \cup s.re,
     !.hm = @ \cup s.hm \cup s.lm]

Remove(ss, i) ==
  LET rest == [k \in 1..(Len(ss) - 1) |-> IF k < i THEN ss[k] ELSE ss[k + 1]]
      voided == [k \in 1..(Len(ss) - 1) |-> IF k < i - 1 THEN [rest[k] EXCEPT !.re = {l \in @ : l[2] \notin Names(ss[i])}] ELSE rest[k]]
  IN IF i > 1 THEN [voided EXCEPT ![i - 1] = Carry(@, ss[i])] ELSE voided

\* The run meets a row whose hold it decides then (preview-holds.ts `runtime`).
Decide ==
  /\ phase = "run" /\ ~failed /\ Cur # 0 /\ segs[Cur].rt
  /\ \E h \in BOOLEAN :
       /\ segs' = [segs EXCEPT ![Cur].hold = h, ![Cur].rt = FALSE]
       /\ protected' = IF h THEN rec ELSE protected
  /\ UNCHANGED <<rec, idOf, live, nextTok, ev, held, newer, runs, failed, interrupts, phase,
                 previewAct, ranAct, savedOn, gone>>

Step ==
  /\ phase = "run" /\ ~failed /\ Cur # 0 /\ ~segs[Cur].rt
  /\ LET i == Cur
         s == segs[i]
         a == Act(i, EvNow(i), HeldNow(i))
         t == nextTok
         addRe == IF a = "reverse" /\ s.reId # s.oldId /\ s.reId \notin Before(i) THEN {<<s.oldId, s.reId>>} ELSE {}
         recAfter == CASE a = "delete" -> None [] a = "reverse" -> t [] OTHER -> rec
         idAfter == IF recAfter = None THEN 0 ELSE IF a = "reverse" THEN s.reId ELSE idOf[recAfter]
         \* An op not undone (held, kept, skipped) left whatever copy the record holds; an op
         \* undone left its new copy only where the record still holds it under a changed id.
         notUndone == a \in {"held", "skip"}
         byId == idAfter = s.newId /\ (MarkByIdOnly \/ s.oldId # s.newId)
         addHm == IF HeldMarks /\ recAfter # None
                     /\ (byId \/ (notUndone /\ (~MarkForwardOnly \/ idAfter = s.newId)))
                    THEN {idAfter} ELSE {}
         saved == [Save(segs, i, addRe, IF SaveHeld THEN addHm ELSE {}) EXCEPT ![i].lm = {}]
     IN /\ ranAct' = IF i = 1 THEN a ELSE ranAct
        /\ live' = CASE a = "delete" -> live \ {rec}
                     [] a = "reverse" -> (live \ {rec}) \cup {t}
                     [] OTHER -> live
        /\ rec' = recAfter
        /\ idOf' = IF a = "reverse" THEN [idOf EXCEPT ![t] = s.reId] ELSE idOf
        /\ nextTok' = IF a = "reverse" THEN t + 1 ELSE nextTok
        /\ ev' = EvNow(i) \cup addRe
        /\ held' = HeldNow(i) \cup addHm
        \* Heuristic: a new id the record still holds guards the older ops, in memory.
        /\ newer' = IF Heuristic /\ ~s.same /\ s.kind = "replace" /\ a # "reverse" /\ RecId = s.newId
                      THEN newer \cup {s.newId} ELSE newer
        /\ savedOn' = savedOn \cup (IF addRe \cup addHm # {} THEN {Target(i)} ELSE {})
        \* The automatic rollback replays its one segment and pops nothing.
        /\ segs' = IF Scenario = "target" THEN saved ELSE Remove(saved, i)
        /\ phase' = IF Scenario = "target" THEN "appended" ELSE phase
        /\ gone' = IF Scenario = "target" THEN gone ELSE gone \cup Names(s)
  /\ UNCHANGED <<protected, runs, failed, interrupts, previewAct>>

\* The run drops an orphaned child segment from the journal it replays: with
\* the on-disk drop's carry (superseded-segments.ts `withoutPendingParentSegments`).
DropOrphan ==
  /\ phase = "drop"
  /\ segs' = IF DropCarries THEN Remove(segs, Len(segs)) ELSE SubSeq(segs, 1, Len(segs) - 1)
  /\ phase' = "run"
  /\ UNCHANGED <<rec, idOf, live, nextTok, protected, ev, held, newer, runs, failed, interrupts,
                 previewAct, ranAct, savedOn, gone>>

\* Another writer appends a segment between the automatic rollback's steps.
ForeignAppend ==
  /\ Scenario = "target" /\ phase = "appended"
  /\ segs' = Append(segs, [Seg("replace", 0, 0, 0, FALSE, FALSE) EXCEPT !.own = FALSE])
  /\ phase' = "second"
  /\ UNCHANGED <<rec, idOf, live, nextTok, protected, ev, held, newer, runs, failed, interrupts,
                 previewAct, ranAct, savedOn, gone>>

\* Its next step's save: the evidence changed since the last one.
SecondSave ==
  /\ Scenario = "target" /\ phase = "second"
  /\ savedOn' = savedOn \cup {Target(1)}
  /\ segs' = Save(segs, 1, ev, {})
  /\ phase' = "done"
  /\ UNCHANGED <<rec, idOf, live, nextTok, protected, ev, held, newer, runs, failed, interrupts,
                 previewAct, ranAct, gone>>

Interrupt ==
  /\ phase = "run" /\ ~failed /\ Cur # 0 /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<segs, rec, idOf, live, nextTok, protected, ev, held, newer, runs, phase,
                 previewAct, ranAct, savedOn, gone>>

\* A re-run starts with nothing in memory: what it knows is in the journal.
Rerun ==
  /\ failed /\ runs < MaxRuns
  /\ failed' = FALSE /\ runs' = runs + 1
  /\ ev' = {} /\ held' = {} /\ newer' = {} /\ gone' = {}
  /\ UNCHANGED <<segs, rec, idOf, live, nextTok, protected, interrupts, phase, previewAct,
                 ranAct, savedOn>>

Finished == phase \in {"run", "done"} /\ ~failed /\ (Cur = 0 \/ phase = "done")
Done == (Finished \/ (failed /\ runs >= MaxRuns)) /\ UNCHANGED vars

Next == Preview \/ DropOrphan \/ Decide \/ Step \/ ForeignAppend \/ SecondSave \/ Interrupt \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Preview) /\ WF_vars(DropOrphan) /\ WF_vars(Decide) /\ WF_vars(Step) /\ WF_vars(ForeignAppend)
          /\ WF_vars(SecondSave) /\ WF_vars(Rerun)

TypeOK == rec \in 0..9 /\ live \subseteq Toks /\ runs \in 1..MaxRuns

\* A copy a held reversal keeps is never deleted.
HeldStays == protected = None \/ protected \in live
\* Every live copy is the recorded one (nothing left untracked).
Tracked == live \subseteq {rec}
\* The rollback finishes: no re-run budget runs out.
ReplayFinishes == ~(failed /\ runs >= MaxRuns)
Finishes == <>Finished
\* With nothing held, every op is undone: the record is the oldest op's old record re-created
\* (under its own name, or a minted id), or gone when the oldest op created it.
Reverted ==
  /\ (Scenario \in {"named", "unique"} /\ Finished) =>
       (rec # None /\ RecId = (IF Scenario = "named" THEN 1 ELSE 4))
  /\ (Scenario \in {"sameidrev", "stale", "chain"} /\ Finished) => (rec = None /\ live = {})
\* The plan shows what the run does.
PreviewAgrees == (previewAct # "" /\ ranAct # "") => previewAct = ranAct
\* Where the run decides a hold itself, the plan never hides the delete it may send.
PreviewCovers == (previewAct # "" /\ ranAct = "delete") => previewAct = "delete"
\* A save lands only on the segment the run replays.
SavedOnOwn == \A k \in savedOn : k <= Len(segs) => segs[k].own
=============================================================================
