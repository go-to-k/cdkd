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

   Code map:
     Begin       kept-child-create.ts#withKeptChildGuard: the refusal over a
                 kept child, which a journaled failed CREATE of the row
                 lifts, then the row saved as unfinished
                 (unfinished-nested-creates.ts#nestedCreateStarted), which the
                 child's first change waits for (Row = "first").
                 "none": before #9540, no row until the create finished.
                 "late": the row's save not waited for.
                 RowAfterGuard = FALSE: the row saved before the refusal.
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
     QuitEarly   a force quit while the guard still reads, so there is no
                 row. QuitSkips: force-quit-flush.ts#inFlightOperationsAsFailed
                 journals no failed CREATE then; FALSE did, and the next
                 create took it for proof that this row made what is kept.
     Kill        SIGKILL: nothing more is written.
     Again       the next deploy of the same app: it continues an unfinished
                 row, and creates one that is not there.
     Destroy     deletes the child when the row is there. KeepExcept:
                 RetainExceptOnCreate keeps the child, as Retain does; FALSE
                 took it as Delete for an unfinished create.
     RevertFailed  `cdkd rollback --revert-failed` of the run that recorded
                 the row (rollback-executor/plan/failed-ops.ts), or the
                 automatic rollback when the child finished and a later step
                 of the create failed (provision-node.ts, noteCreatedChild).

   Assumptions: a child with no row (Row = "none", or one whose row a command
   removed) is kept and named by a destroy, which the model does not show. One
   child: a grandchild repeats the pair one level down. A deploy whose
   template dropped the row takes the row's path through the same delete. *)
EXTENDS FiniteSets

CONSTANTS Row, RowAfterGuard, SaveProven, DropAfterEnd, QuitSkips, KeepExcept

ASSUME Row \in {"none", "late", "first"}
ASSUME {RowAfterGuard, SaveProven, DropAfterEnd, QuitSkips, KeepExcept}
         \subseteq BOOLEAN

VARIABLES pc, policy, kept, made, row, journal, aws

vars == <<pc, policy, kept, made, row, journal, aws>>

Policies == {"Delete", "Retain", "RetainExceptOnCreate"}

TypeOK ==
  /\ pc \in {"start", "begun", "timedout", "down", "destroyed", "reverted"}
  /\ policy \in Policies /\ kept \in BOOLEAN /\ made \in BOOLEAN
  /\ row \in {"none", "creating", "finished"}
  /\ journal \in BOOLEAN
  /\ aws \subseteq {"kept", "new"}

Init ==
  /\ pc = "start"
  /\ policy \in Policies /\ kept \in BOOLEAN
  /\ made = FALSE /\ row = "none" /\ journal = FALSE
  /\ aws = IF kept THEN {"kept"} ELSE {}

RowNow == IF Row = "first" THEN "creating" ELSE "none"

Refused == aws # {} /\ ~journal

Begin ==
  /\ pc = "start"
  /\ pc' = IF Refused THEN "down" ELSE "begun"
  /\ row' = IF Refused /\ RowAfterGuard THEN "none" ELSE RowNow
  /\ UNCHANGED <<policy, kept, made, journal, aws>>

SaveFails ==
  /\ pc = "start" /\ Row = "first" /\ ~Refused
  /\ pc' = IF SaveProven THEN "down" ELSE "begun"
  /\ UNCHANGED <<policy, kept, made, row, journal, aws>>

LateRow ==
  /\ Row = "late" /\ pc = "begun" /\ row = "none"
  /\ row' = "creating"
  /\ UNCHANGED <<pc, policy, kept, made, journal, aws>>

Make ==
  /\ pc = "begun" /\ "new" \notin aws
  /\ made' = TRUE /\ aws' = aws \cup {"new"}
  /\ UNCHANGED <<pc, policy, kept, row, journal>>

Finish ==
  /\ pc = "begun" /\ made
  /\ pc' = "down" /\ row' = "finished"
  /\ UNCHANGED <<policy, kept, made, journal, aws>>

Fail ==
  /\ pc = "begun"
  /\ pc' = "down" /\ journal' = TRUE
  /\ row' = IF aws = {} THEN "none" ELSE row
  /\ UNCHANGED <<policy, kept, made, aws>>

Timeout ==
  /\ pc = "begun"
  /\ pc' = "timedout" /\ journal' = TRUE
  /\ row' = IF aws = {} /\ ~DropAfterEnd THEN "none" ELSE row
  /\ UNCHANGED <<policy, kept, made, aws>>

ChildRunsOn ==
  /\ pc = "timedout"
  /\ pc' = "down"
  /\ \/ made' = TRUE /\ aws' = aws \cup {"new"}
     \/ UNCHANGED <<made, aws>>
  /\ UNCHANGED <<policy, kept, row, journal>>

QuitEarly ==
  /\ pc = "start"
  /\ pc' = "down" /\ journal' = (journal \/ ~QuitSkips)
  /\ UNCHANGED <<policy, kept, made, row, aws>>

Kill ==
  /\ pc \in {"start", "begun", "timedout"}
  /\ pc' = "down"
  /\ UNCHANGED <<policy, kept, made, row, journal, aws>>

Again ==
  /\ pc = "down" /\ row # "finished"
  /\ pc' = IF row = "creating" THEN "begun" ELSE "start"
  /\ UNCHANGED <<policy, kept, made, row, journal, aws>>

Retains ==
  policy = "Retain" \/ (policy = "RetainExceptOnCreate" /\ KeepExcept)

Destroy ==
  /\ pc = "down"
  /\ pc' = "destroyed"
  /\ aws' = IF row # "none" /\ ~Retains THEN {} ELSE aws
  /\ UNCHANGED <<policy, kept, made, row, journal>>

RevertFailed ==
  /\ pc = "down" /\ row = "creating" /\ journal
  /\ pc' = "reverted"
  /\ aws' = IF policy = "Retain" THEN aws ELSE {}
  /\ row' = "none"
  /\ UNCHANGED <<policy, kept, made, journal>>

Next ==
  \/ Begin \/ SaveFails \/ LateRow \/ Make \/ Finish \/ Fail \/ Timeout
  \/ ChildRunsOn \/ QuitEarly \/ Kill \/ Again \/ Destroy \/ RevertFailed

Spec == Init /\ [][Next]_vars

\* A destroy leaves nothing the create made, but by its policy.
NothingForgotten ==
  pc = "destroyed" /\ "new" \in aws => policy # "Delete"

\* As CloudFormation: a destroy keeps what either Retain policy names, and the
\* rollback of the create deletes under RetainExceptOnCreate.
PolicyKept ==
  /\ pc = "destroyed" /\ policy # "Delete" /\ made => "new" \in aws
  /\ pc = "reverted" /\ policy # "Retain" => "new" \notin aws

\* What an earlier Retain kept in the child's record is never deleted.
KeptSurvives == kept => "kept" \in aws
=============================================================================
