--------------------- MODULE CdkdMigrateNestedOutputs ---------------------
(* go-to-k/cdkd#9198. `cdkd import <P> --migrate-from-cloudformation` writes
   P's record, then each nested child's record (parent-first), then deletes
   the CloudFormation stacks, whose exports go with them. A consumer that
   reads an export through `Fn::ImportValue` then needs a cdkd record that
   carries it. Two exports of one tree:
     childExport  declared by the child, its value a parameter P passes it;
     rootExport   declared by P, reading the child's output through
                  `Fn::GetAtt [<child>, Outputs.<key>]` (CDK's export of a
                  nested resource another stack references).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/import/locked-import.ts
     src/cli/commands/import/nested.ts
     src/cli/commands/import/nested-outputs.ts

   Code map:
     RootSave       locked-import.ts#runLockedImport: P's first save; its
                    outputs pass runs here unless an Output may read a nested
                    stack (nested-outputs.ts#outputsMayReadNestedStacks), and
                    then reads the child's record, not yet written.
     ChildSave      nested.ts#importNestedStackChildrenRecursive: the child's
                    save, after its outputs pass when ChildPass = TRUE (main;
                    FALSE before #9198: the child's record kept no outputs).
     AfterChildren  locked-import.ts#runLockedImport after the walk: with
                    RootAfterChildren = TRUE (main) P's pass runs here over
                    the child's recorded outputs
                    (nested-outputs.ts#withNestedOutputAttributes) and P is
                    saved again.
     Fail           the walk throws: the CloudFormation stacks are kept, so
                    their exports still serve the consumer.
     Retire         the CloudFormation stacks are deleted.

   Assumptions: one child; the parameter P passes is plain (an unbindable one
   fails closed to an unknown export set, which the destroy gate covers and
   the unit tests pin); a grandchild repeats the child/root pair one level
   down (nested.ts runs the same AfterChildren step for a child with
   children). *)
EXTENDS Naturals

CONSTANTS ChildPass, RootAfterChildren

ASSUME ChildPass \in BOOLEAN
ASSUME RootAfterChildren \in BOOLEAN

VARIABLES pc, childRecorded, rootRecorded

vars == <<pc, childRecorded, rootRecorded>>

TypeOK ==
  /\ pc \in {"start", "rootSaved", "childSaved", "done", "failed", "retired"}
  /\ childRecorded \in BOOLEAN
  /\ rootRecorded \in BOOLEAN

Init == pc = "start" /\ childRecorded = FALSE /\ rootRecorded = FALSE

\* P's pass reads the child's output from the child's record as it stands.
RootPass == rootRecorded' = childRecorded

RootSave ==
  /\ pc = "start"
  /\ IF RootAfterChildren THEN UNCHANGED rootRecorded ELSE RootPass
  /\ pc' = "rootSaved"
  /\ UNCHANGED childRecorded

ChildSave ==
  /\ pc = "rootSaved"
  /\ childRecorded' = ChildPass
  /\ pc' = "childSaved"
  /\ UNCHANGED rootRecorded

AfterChildren ==
  /\ pc = "childSaved"
  /\ IF RootAfterChildren
       THEN rootRecorded' = childRecorded
       ELSE UNCHANGED rootRecorded
  /\ pc' = "done"
  /\ UNCHANGED childRecorded

Fail ==
  /\ pc \in {"rootSaved", "childSaved"}
  /\ pc' = "failed"
  /\ UNCHANGED <<childRecorded, rootRecorded>>

Retire ==
  /\ pc = "done"
  /\ pc' = "retired"
  /\ UNCHANGED <<childRecorded, rootRecorded>>

Next == RootSave \/ ChildSave \/ AfterChildren \/ Fail \/ Retire

Spec == Init /\ [][Next]_vars

\* Once CloudFormation's exports are gone, cdkd's records carry both.
ExportsServed == pc = "retired" => (childRecorded /\ rootRecorded)
=============================================================================
