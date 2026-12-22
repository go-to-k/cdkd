------------------------ MODULE CdkdLostChildReaders ------------------------
(* A parent re-created under the same physical id takes a child stored in it
   along (a Lambda function and its `AWS::Lambda::Version`).  cdkd re-creates
   the child; when the re-create returns a NEW physical id (a version `:2`),
   every reader of the child (an SSM parameter `Value: {Ref: Ver}`) and every
   reader of such a reader must move to it before the deploy ends.

   Two routes re-create the parent under the same id:
     planned   `--recreate-via-*`: the diff marks the child replaced and
               promotes its readers before the run;
     fallback  an in-place update refused as unsupported, then `--replace`:
               the plan held the child and its readers unchanged.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/execute/lost-children.ts
     src/deployment/deploy-engine/update-replace.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/deploy-engine/execute/fallback-replaced-readers.ts

   Code map:
     Lose        lost-children.ts#enqueueLostChildren: the fallback turns the child's
                 unchanged row into an UPDATE
     ReChild     update-replace.ts#updateByReplacement: a child lost with its parent and not
                 planned as replaced, back under another id, is marked
                 (`Mark`); provision-node.ts#provisionCreateUpdateNode then promotes its unchanged
                 readers, transitively, before any of them dispatches
                 (fallback-replaced-readers.ts#enqueueReadersOfInPlaceReplacement skips a row already
                 updating, so no reader is promoted twice)
     Read(r)     a reader's own node: an UPDATE row re-resolves and writes
                 what it reads; an unchanged row writes nothing

   ASSUMPTIONS: one parent, one child, a chain of two readers (R2 reads R1);
   R2 reads the attribute of R1 that moves with R1's update, the only kind
   of chained reader ReChild promotes (fallback-replaced-readers.ts#promoteReadersOf);
   the promotion runs before any reader dispatches (provision-node.ts#provisionCreateUpdateNode
   awaits it before the child's node completes); a reader's own template
   change makes its row an UPDATE from the plan. *)
EXTENDS Naturals

CONSTANT Mark

Readers == {"R1", "R2"}

VARIABLES route, childId, childRow, row, holds, phase

vars == <<route, childId, childRow, row, holds, phase>>

Init ==
  /\ route = "none" /\ childId = 1 /\ childRow = "NO_CHANGE"
  /\ row = [r \in Readers |-> "NO_CHANGE"]
  /\ holds = [r \in Readers |-> 1]
  /\ phase = "plan"

\* The diff: a planned re-create promotes the child and both readers; the
\* fallback's plan sees nothing, though a reader may carry its own change.
Plan ==
  /\ phase = "plan"
  /\ \E rt \in {"planned", "fallback"}, own \in SUBSET Readers :
       /\ route' = rt
       /\ childRow' = IF rt = "planned" THEN "REPLACE" ELSE "NO_CHANGE"
       /\ row' = [r \in Readers |->
                   IF rt = "planned" \/ r \in own THEN "UPDATE" ELSE "NO_CHANGE"]
  /\ phase' = "parent"
  /\ UNCHANGED <<childId, holds>>

Lose ==
  /\ phase = "parent"
  /\ childRow' = IF route = "fallback" THEN "UPDATE" ELSE childRow
  /\ phase' = "child"
  /\ UNCHANGED <<route, childId, row, holds>>

ReChild ==
  /\ phase = "child"
  /\ \E id \in {1, 2} :
       /\ childId' = id
       /\ row' = IF Mark /\ id # 1 /\ childRow # "REPLACE"
                   THEN [r \in Readers |-> IF row[r] = "NO_CHANGE" THEN "UPDATE" ELSE row[r]]
                   ELSE row
  /\ phase' = "R1"
  /\ UNCHANGED <<route, childRow, holds>>

Read(r, source, next) ==
  /\ phase = r
  /\ holds' = IF row[r] = "UPDATE" THEN [holds EXCEPT ![r] = source] ELSE holds
  /\ phase' = next
  /\ UNCHANGED <<route, childId, childRow, row>>

Done == phase = "done" /\ UNCHANGED vars

Next ==
  \/ Plan \/ Lose \/ ReChild
  \/ Read("R1", childId, "R2")
  \/ Read("R2", holds["R1"], "done")
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ route \in {"none", "planned", "fallback"}
  /\ childId \in {1, 2}
  /\ childRow \in {"NO_CHANGE", "UPDATE", "REPLACE"}
  /\ row \in [Readers -> {"NO_CHANGE", "UPDATE"}]
  /\ holds \in [Readers -> {1, 2}]
  /\ phase \in {"plan", "parent", "child", "R1", "R2", "done"}

\* After the deploy, every reader names the child's live id: none is left on
\* the deleted one, in AWS or in state.
ReaderOnLiveChild ==
  phase = "done" => \A r \in Readers : holds[r] = childId
=============================================================================
