-------------------- MODULE CdkdUnfinishedNestedCreate --------------------
(* go-to-k/cdkd#9540. The CREATE of a nested stack's row in its parent, ended
   by a success, a failure under --no-rollback, a force quit or a kill, then
   `cdkd destroy` of the parent. The child's resources are in the child's own
   record, so the destroy reaches them only through something of the parent's
   that names the child: its row, or its journal. The child's record can also
   hold what a Retain policy kept there, which the create refuses to take
   over and no destroy of the parent may delete.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/unfinished-nested-creates.ts
     src/provisioning/providers/nested-stack/kept-child-create.ts

   Code map:
     Begin       kept-child-create.ts#withKeptChildGuard: the refusal over a
                 kept child, then the row saved as unfinished
                 (unfinished-nested-creates.ts#nestedCreateStarted), which the
                 child's first save waits for (Row = "first").
                 "none": before #9540, no row until the create finished.
                 "late": the row's save not waited for.
                 RowAfterGuard = FALSE: the row saved before the refusal.
     LateRow     the save of Row = "late" landing.
     Make        the child's record names a resource it made.
     Finish      the create returns and the row is recorded as finished.
     Fail        a failure without a rollback: a failed CREATE in the
                 parent's journal and, once the child deployed, a segment of
                 the same run in the child's.
     QuitEarly   a force quit while the guard still reads: the failed CREATE
                 is journaled, and the child has no segment of the run.
     Kill        SIGKILL: nothing more is written.
     Destroy     deletes the child when the row is there, or when Adopt finds
                 the failed CREATE in the journal
                 (unfinished-nested-creates.ts#adoptUnfinishedNestedCreates);
                 Proof also wants the child's segment of that run.

   Assumptions: `old` is a run of a cdkd before #9540, whose record the fixed
   cdkd then destroys. Killed, it left nothing that names the child, so the
   destroy only reports the child record it kept. One child: a grandchild
   repeats the pair one level down. A deploy whose template dropped the row
   takes the row's path through the same delete. *)
EXTENDS FiniteSets

CONSTANTS Row, RowAfterGuard, Adopt, Proof

ASSUME Row \in {"none", "late", "first"}
ASSUME RowAfterGuard \in BOOLEAN
ASSUME Adopt \in BOOLEAN
ASSUME Proof \in BOOLEAN

VARIABLES pc, old, retain, kept, killed, row, parentJournal, childJournal, aws

vars == <<pc, old, retain, kept, killed, row, parentJournal, childJournal, aws>>

TypeOK ==
  /\ pc \in {"start", "begun", "made", "down", "destroyed"}
  /\ old \in BOOLEAN /\ retain \in BOOLEAN /\ kept \in BOOLEAN
  /\ killed \in BOOLEAN
  /\ row \in {"none", "creating", "finished"}
  /\ parentJournal \in BOOLEAN /\ childJournal \in BOOLEAN
  /\ aws \subseteq {"kept", "new"}

Init ==
  /\ pc = "start"
  /\ old \in BOOLEAN /\ retain \in BOOLEAN /\ kept \in BOOLEAN
  /\ killed = FALSE /\ row = "none"
  /\ parentJournal = FALSE /\ childJournal = FALSE
  /\ aws = IF kept THEN {"kept"} ELSE {}

RowNow == IF Row = "first" /\ ~old THEN "creating" ELSE "none"

Begin ==
  /\ pc = "start"
  /\ pc' = IF kept THEN "down" ELSE "begun"
  /\ row' = IF kept /\ RowAfterGuard THEN "none" ELSE RowNow
  /\ UNCHANGED <<old, retain, kept, killed, parentJournal, childJournal, aws>>

LateRow ==
  /\ Row = "late" /\ ~old
  /\ pc \in {"begun", "made"} /\ row = "none"
  /\ row' = "creating"
  /\ UNCHANGED <<pc, old, retain, kept, killed, parentJournal, childJournal, aws>>

Make ==
  /\ pc = "begun"
  /\ pc' = "made" /\ aws' = aws \cup {"new"}
  /\ UNCHANGED <<old, retain, kept, killed, row, parentJournal, childJournal>>

Finish ==
  /\ pc = "made"
  /\ pc' = "down" /\ row' = "finished"
  /\ UNCHANGED <<old, retain, kept, killed, parentJournal, childJournal, aws>>

Fail ==
  /\ pc \in {"begun", "made"}
  /\ pc' = "down"
  /\ parentJournal' = TRUE /\ childJournal' = (pc = "made")
  /\ UNCHANGED <<old, retain, kept, killed, row, aws>>

QuitEarly ==
  /\ pc = "start"
  /\ pc' = "down" /\ parentJournal' = TRUE
  /\ UNCHANGED <<old, retain, kept, killed, row, childJournal, aws>>

Kill ==
  /\ pc \in {"start", "begun", "made"}
  /\ pc' = "down" /\ killed' = TRUE
  /\ UNCHANGED <<old, retain, kept, row, parentJournal, childJournal, aws>>

Addressed ==
  \/ row # "none"
  \/ Adopt /\ parentJournal /\ (Proof => childJournal)

Destroy ==
  /\ pc = "down"
  /\ pc' = "destroyed"
  /\ aws' = IF Addressed /\ ~retain THEN {} ELSE aws
  /\ UNCHANGED <<old, retain, kept, killed, row, parentJournal, childJournal>>

Next ==
  \/ Begin \/ LateRow \/ Make \/ Finish \/ Fail \/ QuitEarly \/ Kill \/ Destroy

Spec == Init /\ [][Next]_vars

\* A destroy leaves nothing the create made, but by Retain or an old kill.
NothingForgotten ==
  pc = "destroyed" /\ "new" \in aws => retain \/ (old /\ killed)

\* What an earlier Retain kept in the child's record is never deleted.
KeptSurvives == kept => "kept" \in aws
=============================================================================
