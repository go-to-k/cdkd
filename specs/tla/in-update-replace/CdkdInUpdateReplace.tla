------------------------- MODULE CdkdInUpdateReplace -------------------------
(* go-to-k/cdkd#9386. A provider that replaces the resource inside its own
   `update()` (an IAM role or managed policy renamed, an ACM certificate, an
   API Gateway resource whose PathPart changed) creates the copy first, awaits
   `beforeOldDelete`, then deletes the resource the record names; the caller
   records the copy only once `update()` returns. A kill -9 after the delete
   and before that save, then the next `cdkd deploy`: the deploy reads the
   marked record gone, drops it and creates the resource again, while the
   copy is live and named by no record. With an explicit name (the role
   case) the create collides with the copy; otherwise the copy is untracked.
   The window is the same on a deploy's in-update replacement and on a
   rollback's in-place revert whose `update()` replaces.

   go-to-k/cdkd#9397. Under `UpdateReplacePolicy: Retain` the provider deleted
   the old resource all the same, where CloudFormation keeps it. The caller now
   passes `retainOldOnReplace`, and the provider returns once the copy exists:
   no hook, no delete; the old resource stays, untracked, as the engine's own
   Retain replacement leaves it (`KeepOnRetain`).

   go-to-k/cdkd#9407. A provider that replaces delete-first (a renamed Route 53
   record, an SNS subscription, an EC2 route, a security group ingress rule;
   `DeleteFirst`) deleted the old resource under Retain before its create. Now,
   under `retainOldOnReplace`, it creates the copy first and returns, or
   refuses before sending anything where the copy cannot sit beside the kept
   resource; the engine's and the rollback's `beforeReplace('delete-first')`
   refuse a provider that ignores the flag (`CreateFirstOnRetain`). A re-create
   of a change CloudFormation updates in place is not a Retain replacement: it
   is this model's `Retain = FALSE`.

   go-to-k/cdkd#9425. Such an in-place re-create under a record carrying
   Retain (`RecordRetain`, with `Retain = FALSE`) was journaled as a plain
   replacement, so a rollback of a later failure re-created the old
   configuration while the record's Retain pinned the new copy: SNS refuses
   the second subscription of an endpoint, or two rules stay. The journal now
   carries the verdict (`JournalsInPlace`), and the rollback deletes the new
   copy first, as CloudFormation reverts the update in place.

   go-to-k/cdkd#9437. A delete-first provider whose create fails after its old
   delete journaled the failed update as an SDK update that removes nothing,
   so its rollback read the old resource gone, called it deleted outside cdkd
   and re-created nothing, the record naming a resource AWS no longer has. The
   provider now reports its delete (`deleteOldFirst`), the failed op is
   journaled with the old resource gone (`JournalsOldGone`), and both rollback
   drivers re-create it (`FailedRollback`).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/deploy-engine/update-in-place/repoint-on-copy.ts
     src/deployment/deploy-engine/update-in-place/retain-on-replace.ts
     src/deployment/deploy-engine/replacement/in-update-repoint.ts
     src/deployment/deploy-engine/replacement/delete-marker.ts
     src/deployment/rollback-executor/in-update-repoint.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-failed.ts
     src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/rollback-executor/replay-reverse-replacement.ts

   Code map:
     PreDelete  a delete-first provider's delete of the old resource, after
                `beforeReplace('delete-first')` marks the record. Under Retain with
                CreateFirstOnRetain the provider asks `beforeReplace('create-first')`
                instead and goes on at Create, or refuses (Refuse); the hook refuses a
                provider ignoring the flag (update-in-place.ts, and
                rollback-executor/in-update-repoint.ts#replayInUpdateRepoint, through
                replacement/in-update-repoint.ts#retainedDeleteFirstRefusal).
     Create     the provider's create of the copy (`update()`'s own create). Under
                Retain with KeepOnRetain, `update()` returns here
                (`UpdateContext.retainOldOnReplace`), and the hook refuses the delete
                (replacement/in-update-repoint.ts#retainedOldDeleteRefusal).
     Hook       `beforeOldDelete(copy)`, one save:
                Repoint = TRUE: replacement/in-update-repoint.ts#inUpdateRepoint saves the record
                on the copy with the old resource listed in `supersededResources`
                (repoint-on-copy.ts#forwardInUpdateRepoint for a deploy,
                rollback-executor/in-update-repoint.ts#replayInUpdateRepoint for a revert);
                Repoint = FALSE: the `destroyUnsettled` marker save naming the
                record (delete-marker.ts#beforeOldDelete), its record still on the
                old resource.
     Delete     the provider's delete of the old resource; AWS takes it at once.
     Save       the step's save after `update()` returns: the record on the
                copy, the entry dropped (`settle`), the mark settled; a Retain
                survivor is named retained (retain-on-replace.ts#keepRetainedInUpdateOld,
                rollback-executor/in-update-repoint.ts#keepingRetained), never listed.
     Kill       kill -9 after the hook's save: nothing more is written.
     Deploy     the next deploy: destroy-unsettled.ts#reconcileDestroyUnsettled
                drops a marked record AWS reports gone; the cleanup deletes each
                listed copy (a gone one drops out); a resource left with no
                record is created under the name the template declares, which
                the copy holds.
     Rollback   a later resource's failure, the automatic rollback or
                `cdkd rollback` reversing the completed op from its journal entry
                (execute/provision-node.ts journals `cfnUpdatesInPlace`;
                replay-reverse-replacement.ts#replayReverseReplacement reads the
                new copy's record through #reversedNewCopyRecord); "re" is the
                old configuration re-created.
     CreateFails the provider's create of the copy fails; `update()` throws
                (execute/provision-node.ts journals the failed op from what the
                provider reported through update-in-place.ts's `onOldDelete`).
     FailedRollback the rollback of that failure: a journaled gone old resource is
                re-created (replay-failed-replaced-deleted.ts); otherwise the failed
                op reads as an SDK update, and the gone resource as deleted outside
                cdkd, so nothing is re-created.

   ASSUMPTIONS: a kill between the copy's create and the hook's save is the
   window every create has (no record yet names what it made) and is not
   this model's; the hook's save lands (one that does not sends no delete and
   is the unit tests'); a delete AWS takes is immediate; existence reads are
   conclusive. `Repoint` is per call in the code: an old resource that cannot
   be listed (a copy with NoEcho attributes, a driver with no superseded list;
   before #9397 also `UpdateReplacePolicy: Retain`) takes the marker save,
   which is `Repoint = FALSE`. A kill under Retain between the copy's create and
   the step's save is the create's own window, as above. An `update()` that throws after the hook keeps the
   re-point, so the next save writes the hook's body again: the same state
   as a kill at "delete" or "save". A delete-first replacement's kill between
   its create and the step's save is the create's own window too. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Repoint, Retain, KeepOnRetain, DeleteFirst, CreateFirstOnRetain,
          RecordRetain, JournalsInPlace, JournalsOldGone

\* What the next deploy leaves to the user: the Retain survivor, never recorded.
Kept == IF Retain THEN {"old"} ELSE {}

Copies == {"old", "copy", "re"}

VARIABLES aws, rec, listed, marked, pc, collided

vars == <<aws, rec, listed, marked, pc, collided>>

Init ==
  /\ aws = {"old"} /\ rec = "old" /\ listed = {} /\ marked = FALSE
  /\ pc = (IF DeleteFirst THEN "predelete" ELSE "create") /\ collided = FALSE

PreDelete ==
  /\ pc = "predelete"
  /\ IF Retain /\ CreateFirstOnRetain
       THEN UNCHANGED <<aws, marked>>
       ELSE /\ aws' = aws \ {"old"} /\ marked' = TRUE
  /\ pc' = "create"
  /\ UNCHANGED <<rec, listed, collided>>

\* The copy cannot sit beside the kept resource, or the provider ignored the flag: nothing is sent.
Refuse ==
  /\ pc = "predelete" /\ Retain /\ CreateFirstOnRetain
  /\ pc' = "refused"
  /\ UNCHANGED <<aws, rec, listed, marked, collided>>

Create ==
  /\ pc = "create"
  /\ aws' = aws \cup {"copy"}
  /\ pc' = IF (Retain /\ KeepOnRetain) \/ DeleteFirst THEN "returned" ELSE "hook"
  /\ UNCHANGED <<rec, listed, marked, collided>>

Hook ==
  /\ pc = "hook"
  /\ IF Repoint /\ ~Retain
       THEN /\ rec' = "copy" /\ listed' = {"old"} /\ UNCHANGED marked
       ELSE /\ marked' = TRUE /\ UNCHANGED <<rec, listed>>
  /\ pc' = "delete"
  /\ UNCHANGED <<aws, collided>>

Delete ==
  /\ pc = "delete"
  /\ aws' = aws \ {"old"} /\ pc' = "save"
  /\ UNCHANGED <<rec, listed, marked, collided>>

Save ==
  /\ pc \in {"save", "returned"}
  /\ rec' = "copy" /\ listed' = {} /\ marked' = FALSE /\ pc' = "done"
  /\ UNCHANGED <<aws, collided>>

Kill ==
  /\ pc \in {"delete", "save"}
  /\ pc' = "killed"
  /\ UNCHANGED <<aws, rec, listed, marked, collided>>

\* The next deploy, its template declaring the configuration the copy holds.
Deploy ==
  /\ pc \in {"killed", "done"}
  /\ LET kept == IF marked /\ rec \notin aws THEN "none" ELSE rec
         left == aws \ listed
     IN /\ IF kept = "none"
             THEN IF "copy" \in left
                    THEN /\ collided' = TRUE /\ aws' = left /\ rec' = "none"
                    ELSE /\ aws' = left \cup {"re"} /\ rec' = "re"
                         /\ UNCHANGED collided
             ELSE /\ aws' = left /\ rec' = kept /\ UNCHANGED collided
  /\ listed' = {} /\ marked' = FALSE /\ pc' = "deployed"

\* The rollback of a later failure, the template's previous configuration desired.
Rollback ==
  /\ pc = "done" /\ ~Retain
  /\ IF RecordRetain /\ ~JournalsInPlace
       THEN IF DeleteFirst
              \* The copy holds what the old configuration's create asks for.
              THEN /\ collided' = TRUE /\ UNCHANGED <<aws, rec>>
              ELSE /\ aws' = aws \cup {"re"} /\ rec' = "re" /\ UNCHANGED collided
       ELSE /\ aws' = (aws \ {"copy"}) \cup {"re"} /\ rec' = "re" /\ UNCHANGED collided
  /\ listed' = {} /\ marked' = FALSE /\ pc' = "rolledback"

\* The copy's create fails: nothing is made, and `update()` throws.
CreateFails ==
  /\ pc = "create"
  /\ pc' = "failed"
  /\ UNCHANGED <<aws, rec, listed, marked, collided>>

\* The rollback of the failed update, the record still on the old resource.
FailedRollback ==
  /\ pc = "failed"
  /\ IF rec \notin aws /\ JournalsOldGone
       THEN /\ aws' = aws \cup {"re"} /\ rec' = "re"
       ELSE UNCHANGED <<aws, rec>>
  /\ listed' = {} /\ marked' = FALSE /\ pc' = "failrolledback"
  /\ UNCHANGED collided

Next == PreDelete \/ Refuse \/ Create \/ Hook \/ Delete \/ Save \/ Kill \/ Deploy \/ Rollback
        \/ CreateFails \/ FailedRollback

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \subseteq Copies /\ rec \in Copies \cup {"none"} /\ listed \subseteq Copies
  /\ marked \in BOOLEAN /\ collided \in BOOLEAN
  /\ pc \in {"predelete", "refused", "create", "hook", "delete", "save", "returned", "done",
             "killed", "deployed", "rolledback", "failed", "failrolledback"}

\* After the next deploy, the record names every live copy but a Retain survivor, and nothing
\* collided.
NoUntrackedCopy == pc = "deployed" => (~collided /\ aws \ Kept = {rec})

\* UpdateReplacePolicy: Retain keeps the old resource, as CloudFormation does (#9397, #9407).
RetainKeepsOld == Retain => "old" \in aws

\* A rollback of an in-place re-create leaves the old configuration alone, recorded (#9425).
RollbackReverts == pc = "rolledback" => (~collided /\ aws = {rec} /\ rec = "re")

\* A rollback of a failed re-create leaves the record on a live resource (#9437).
FailedRollbackRestores == pc = "failrolledback" => rec \in aws

=============================================================================
