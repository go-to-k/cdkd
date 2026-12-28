-------------------- MODULE CdkdUnfinishedNestedCreate --------------------
(* go-to-k/cdkd#9540. The CREATE of a nested stack's row in its parent, ended
   by a success, a failure under --no-rollback, a timeout, a force quit or a
   kill, then `cdkd destroy` of the parent. The child's resources are in the
   child's own record, and only a row of the parent's record lets a command of
   the parent delete them. The child's record can also hold what a Retain
   policy kept there, which the create refuses to take over and no destroy of
   the parent may delete.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/unfinished-nested-creates.ts
     src/provisioning/providers/nested-stack/kept-child-create.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/deploy-engine/execute/force-quit-flush.ts
     src/deployment/prior-attempt-scope.ts
     src/cli/commands/orphan.ts

   Code map:
     Begin       kept-child-create.ts#withKeptChildGuard: the refusal over a
                 kept child, then the row saved as unfinished
                 (unfinished-nested-creates.ts#nestedCreateStarted), which the
                 child's first change waits for (Row = "first").
                 "none": before #9540, no row until the create finished.
                 "late": the row's save not waited for.
                 RowAfterGuard = FALSE: the row saved before the refusal.
                 Owns lifts the refusal (prior-attempt-scope.ts,
                 journalOwnsNestedChild): a failed CREATE journaled "bare",
                 with no id, as only a cdkd before #9540 did. One that names
                 the child was journaled with a row, so a command removed the
                 row; NamedOwns = TRUE took it for proof too.
                 inRecord = FALSE: only the child's own journal names what it
                 holds (a create that failed after AWS made the resource, or a
                 pending Cloud Control request), so its record is empty.
                 JournalSeen (kept-child-create.ts, childJournalHolds): the
                 refusal reads that journal too; FALSE: the record only.
     SaveFails   no save of the row landed, not even the retry
                 (execute.ts, saveRecordNow): the child stops before its
                 first change. SaveProven = FALSE: it goes on.
     LateRow     the save of Row = "late" landing.
     Make        the child makes a resource and its record names it.
     Finish      the create returns and the row is recorded as finished.
     Fail        a failure without a rollback: a failed CREATE in the
                 parent's journal. The row goes when the child tracks nothing
                 (unfinished-nested-creates.ts#dropRowOfEmptyChild).
     Timeout     --resource-timeout ends the parent's wait while the child
                 runs on; ChildRunsOn is what it still does. DropAfterEnd:
                 dropRowOfEmptyChild leaves the row of such a child; FALSE
                 read "tracks nothing" and dropped it.
     OutputsFail the child finished, the read of its outputs failed, and the
                 automatic rollback deletes the child (provision-node.ts,
                 noteCreatedChild). OnlyEmpty: only one that held nothing
                 when this deploy started; FALSE: any.
     StopEarly   an interrupt, a force quit or a failed read while the guard
                 still reads, so there is no row. StopSkips:
                 provision-node.ts and force-quit-flush.ts,
                 inFlightOperationsAsFailed, journal no failed CREATE then;
                 FALSE did, bare, and the next create took over what is kept.
     Orphan      `cdkd orphan` of the row: what the child holds is the
                 user's now. OrphanDisowns: orphan.ts supersedes the row's
                 journal, or a bare one of an earlier cdkd stays in force.
     Kill        SIGKILL: nothing more is written.
     Again       the next deploy of the same app: it continues an unfinished
                 row, and creates one that is not there.
     Destroy     deletes the child when the row is there. KeepExcept:
                 RetainExceptOnCreate keeps the child, as Retain does; FALSE
                 took it as Delete for an unfinished create.
     RevertFailed  `cdkd rollback --revert-failed` of the run that recorded
                 the row (rollback-executor/plan/failed-ops.ts).

   Init: a clean child, one that a Retain policy kept ("kept"), or what a
   cdkd before #9540 left with a bare failed CREATE ("old").

   Assumptions: a child with no row is kept and named by a destroy, which the model does not show. One
   child: a grandchild repeats the pair one level down. A deploy whose
   template dropped the row takes the row's path through the same delete. *)
EXTENDS FiniteSets

CONSTANTS Row, RowAfterGuard, SaveProven, DropAfterEnd, StopSkips, KeepExcept,
          NamedOwns, OnlyEmpty, OrphanDisowns, JournalSeen

ASSUME Row \in {"none", "late", "first"}
ASSUME {RowAfterGuard, SaveProven, DropAfterEnd, StopSkips, KeepExcept,
        NamedOwns, OnlyEmpty, OrphanDisowns, JournalSeen} \subseteq BOOLEAN

VARIABLES pc, policy, kept, made, row, journal, aws, held, inRecord

vars == <<pc, policy, kept, made, row, journal, aws, held, inRecord>>

Policies == {"Delete", "Retain", "RetainExceptOnCreate"}

TypeOK ==
  /\ pc \in {"start", "begun", "timedout", "down", "destroyed", "reverted",
            "undone"}
  /\ policy \in Policies /\ kept \in BOOLEAN /\ made \in BOOLEAN
  /\ row \in {"none", "creating", "finished"}
  /\ journal \in {"none", "bare", "named"}
  /\ aws \subseteq {"kept", "old", "new"} /\ held \in BOOLEAN

Init ==
  /\ pc = "start"
  /\ policy \in Policies
  /\ made = FALSE /\ row = "none" /\ held = FALSE
  /\ inRecord \in BOOLEAN
  /\ \/ kept = FALSE /\ aws = {} /\ journal = "none"
     \/ kept = TRUE /\ aws = {"kept"} /\ journal = "none"
     \/ kept = FALSE /\ aws = {"old"} /\ journal = "bare"

RowNow == IF Row = "first" THEN "creating" ELSE "none"

Owns == journal = "bare" \/ (NamedOwns /\ journal = "named")

Refused == aws # {} /\ ~Owns /\ (inRecord \/ JournalSeen)

\* With no id when there is no row to name it.
Failed(r) == IF r = "none" THEN journal ELSE "named"

Begin ==
  /\ pc = "start"
  /\ pc' = IF Refused THEN "down" ELSE "begun"
  /\ row' = IF Refused /\ RowAfterGuard THEN "none" ELSE RowNow
  /\ held' = (aws # {})
  /\ UNCHANGED <<policy, kept, made, journal, aws>>

SaveFails ==
  /\ pc = "start" /\ Row = "first" /\ ~Refused
  /\ pc' = IF SaveProven THEN "down" ELSE "begun"
  /\ UNCHANGED <<policy, kept, made, row, journal, aws, held>>

LateRow ==
  /\ Row = "late" /\ pc = "begun" /\ row = "none"
  /\ row' = "creating"
  /\ UNCHANGED <<pc, policy, kept, made, journal, aws, held>>

Make ==
  /\ pc = "begun" /\ "new" \notin aws
  /\ made' = TRUE /\ aws' = aws \cup {"new"}
  /\ UNCHANGED <<pc, policy, kept, row, journal, held>>

Finish ==
  /\ pc = "begun" /\ made
  /\ pc' = "down" /\ row' = "finished"
  /\ UNCHANGED <<policy, kept, made, journal, aws, held>>

Fail ==
  /\ pc = "begun"
  /\ pc' = "down"
  /\ row' = IF aws = {} THEN "none" ELSE row
  /\ journal' = Failed(row')
  /\ UNCHANGED <<policy, kept, made, aws, held>>

Timeout ==
  /\ pc = "begun"
  /\ pc' = "timedout"
  /\ row' = IF aws = {} /\ ~DropAfterEnd THEN "none" ELSE row
  /\ journal' = Failed(row')
  /\ UNCHANGED <<policy, kept, made, aws, held>>

ChildRunsOn ==
  /\ pc = "timedout"
  /\ pc' = "down"
  /\ \/ made' = TRUE /\ aws' = aws \cup {"new"}
     \/ UNCHANGED <<made, aws>>
  /\ UNCHANGED <<policy, kept, row, journal, held>>

OutputsFail ==
  /\ pc = "begun" /\ made /\ row = "creating"
  /\ IF (held /\ OnlyEmpty) \/ policy = "Retain"
       THEN pc' = "down" /\ journal' = "named" /\ UNCHANGED <<row, aws>>
       ELSE pc' = "undone" /\ aws' = {} /\ row' = "none" /\ UNCHANGED journal
  /\ UNCHANGED <<policy, kept, made, held>>

StopEarly ==
  /\ pc = "start"
  /\ pc' = "down" /\ journal' = IF StopSkips THEN journal ELSE "bare"
  /\ UNCHANGED <<policy, kept, made, row, aws, held>>

Kill ==
  /\ pc \in {"start", "begun", "timedout"}
  /\ pc' = "down"
  /\ UNCHANGED <<policy, kept, made, row, journal, aws, held>>

Again ==
  /\ pc = "down" /\ row # "finished"
  /\ pc' = IF row = "creating" THEN "begun" ELSE "start"
  /\ held' = (held \/ row = "creating")
  /\ UNCHANGED <<policy, kept, made, row, journal, aws>>

Orphan ==
  /\ pc = "down" /\ row # "none" /\ ~kept
  /\ row' = "none" /\ made' = FALSE
  /\ kept' = (aws # {}) /\ aws' = IF aws = {} THEN {} ELSE {"kept"}
  /\ journal' = IF OrphanDisowns THEN "none" ELSE journal
  /\ UNCHANGED <<pc, policy, held>>

Retains ==
  policy = "Retain" \/ (policy = "RetainExceptOnCreate" /\ KeepExcept)

Destroy ==
  /\ pc = "down"
  /\ pc' = "destroyed"
  /\ aws' = IF row # "none" /\ ~Retains THEN {} ELSE aws
  /\ UNCHANGED <<policy, kept, made, row, journal, held>>

RevertFailed ==
  /\ pc = "down" /\ row = "creating" /\ journal = "named"
  /\ pc' = "reverted"
  /\ aws' = IF policy = "Retain" THEN aws ELSE {}
  /\ row' = "none"
  /\ UNCHANGED <<policy, kept, made, journal, held>>

Step ==
  \/ Begin \/ SaveFails \/ LateRow \/ Make \/ Finish \/ Fail \/ Timeout
  \/ OutputsFail \/ ChildRunsOn \/ StopEarly \/ Kill \/ Again \/ Orphan \/ Destroy
  \/ RevertFailed

Next == Step /\ UNCHANGED inRecord

Spec == Init /\ [][Next]_vars

\* A destroy leaves nothing the create made, but by its policy.
NothingForgotten ==
  pc = "destroyed" /\ "new" \in aws => policy # "Delete"

\* As CloudFormation: a destroy keeps what either Retain policy names, and the
\* rollback of the create deletes under RetainExceptOnCreate.
PolicyKept ==
  /\ pc = "destroyed" /\ policy # "Delete" /\ made => "new" \in aws
  /\ pc = "reverted" /\ policy # "Retain" => "new" \notin aws

\* What an earlier Retain or an orphan kept in the child's record is never
\* deleted.
KeptSurvives == kept => "kept" \in aws

\* The automatic rollback deletes no child that held something before.
RollbackOwn == pc = "undone" => ~held
=============================================================================
