----------------------- MODULE CdkdDestroyInterrupt ------------------------
(* go-to-k/cdkd#9194, #9207, #9227, #9242, #9464, #9514, #9452, #9548, #9625. `cdkd destroy`, and a deploy's cleanup pass
   deleting the resources removed from its template, drop a resource's record
   only after its delete returns; a deploy replacing a resource by deleting the
   old one before its successor's record is saved (Op = "replace") rewrites the
   record only after the successor exists. A force-quit (the second Ctrl-C) or a kill
   while a delete is in flight leaves the record of a resource AWS already
   deleted; the next `cdkd deploy`, whose template declares it (a removal added
   back), must not read that record as a live, unchanged resource. A failed
   deploy's automatic rollback (Op = "rollback") deletes what the deploy
   created and reverts what it updated; the next deploy goes forward again
   with the failed deploy's template, so a record a kill left at the failed
   deploy's values must not read as unchanged either.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/under-lock.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/unsettled-marker.ts
     src/cli/commands/stack-lock-guard.ts
     src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts
     src/deployment/deploy-engine/execute/cleanup-removals.ts
     src/deployment/deploy-engine/execute/removal-marker.ts
     src/deployment/deploy-engine/replacement/delete-marker.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/rollback-executor/replay-delete-marks.ts
     src/deployment/rollback-executor/recreate-marker.ts
     src/deployment/rollback-executor/replay-single.ts
     src/deployment/rollback-executor/revert-write-marks.ts
     src/deployment/deploy-engine/rollback/step-saves.ts
     src/deployment/deploy-engine/rollback/perform.ts
     src/deployment/deploy-engine/execute/rollback-step-save.ts
     src/cli/commands/diff-recursive/unsettled-suspects.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/deferred-readers.ts
     src/deployment/rollback-executor/replay-failed-replaced-deleted.ts
     src/deployment/nested-child-journal.ts
     src/deployment/nested-child-failed-ops.ts
     src/state/destroy-unsettled.ts
     src/deployment/rollback-executor/replay-failed-skips.ts
     src/deployment/rollback-executor/plan/delete-first.ts
     src/deployment/rollback-executor/plan/failed-ops.ts
     src/deployment/rollback-executor/recreate-stamp.ts
     src/deployment/rollback-executor/recreated-copy-read.ts
     src/deployment/rollback-executor/reversal-stamp.ts
     src/deployment/rollback-executor/replay-completed.ts

   Code map (destroy; the removal pass's twin after each "/"):
     MarkAll       write A: the save of `destroyUnsettled` (every record
                   suspect) before the first delete (under-lock.ts#destroyStackUnderLock
                   / removal-marker.ts#RemovalMarking, naming each removal).
     Send(r)       a delete dispatched (delete-resource.ts#deleteStackResource:
                   deleteProgress.inFlight); AWS takes it at once (the worst case).
     Settle(r)     the delete returned: the record leaves the state
                   (remainingResources, persistStateAfterDelete / the save after
                   cleanup-removals.ts#deleteRemoval).
     Abandon(r)    the delete stopped without AWS reporting it gone (a fired
                   deadline, an interrupted wait), so AWS may still finish it:
                   the record is kept (deleteProgress.notGone /
                   RemovalProgress.notGone).
     Kill          kill -9: nothing more is written.
     ForceQuit     write B: the registered force-quit flush saves the records
                   left with the deletes in flight as the suspects
                   (unsettled-marker.ts#destroyMarkerNow via stack-lock-guard.ts's
                   exitAfterForceQuitFlush); it may not land (bounded wait), so
                   either the narrowed marker or the earlier one survives.
     Finish        every dispatched delete settled: the last save keeps only the
                   abandoned deletes as suspects (destroyMarkerNow /
                   removal-marker.ts#RemovalMarking).
     Deploy        the next deploy (deploy-flow/destroy-unsettled.ts#reconcileDestroyUnsettled):
                   a suspect record whose resource AWS reports gone is dropped,
                   so the diff creates it; then every declared resource with no
                   record is created. A suspect AWS still reports stays suspect
                   for a later deploy inside a settle window: with a sent delete
                   gone at once (below) that only re-reads a live resource, so
                   the model clears the marker.

   Replacement map (Op = "replace"; the next deploy's template reverts the change):
     MarkR(r)      the marker save naming r before its old delete
                   (delete-marker.ts#beforeOldDelete; one
                   save may name several, so batching is the same step per id).
     SendR(r)      the old delete sent, by each site awaiting beforeOldDelete
                   first; AWS takes it at once.
     CreateR(r)    the successor created; its record is still in memory only.
     SaveR(r)      the save after the node (provision-node.ts#provisionCreateUpdateNode
                   settles r first, so one body writes the successor's record and
                   drops r's mark).
     Kill          as above; a force-quit's flush saves the same marker, so it is
                   the same step here.

   Rollback map (Op = "rollback"; odd r: a created resource the rollback
   deletes, even r: an in-place update it reverts):
     BeginB        the save naming every in-place revert's keys `unsettledProperties`,
                   which lands before the first revert is sent or the revert is not
                   sent (revert-write-marks.ts#RevertWriteMarks, replay-delete-marks.ts#revertGate).
                   A deploy's `cdkd diff` reads the suspects the same way as Deploy
                   below (diff-recursive/unsettled-suspects.ts).
     MarkB(r)      the marker save naming r before its delete
                   (replay-delete-marks.ts#markedReplayDelete).
     SendB(r)      the delete sent (replay-orphan-delete.ts and the other
                   marked arms); the in-memory record leaves.
     RevertB(r)    the revert's update sent; AWS holds the old values; the
                   in-memory record is rebuilt from them.
     RefuseB(r)    the revert ends before its send (a pre-send check, a held
                   revert, --orphan, a skip): AWS and the record keep the new
                   values, and no send is noted (replay-single.ts#replaySingle).
     FailB(r)      the revert was sent and failed or timed out: AWS holds either
                   values, and the record keeps the new ones.
     SaveB(r)      the step's save (`afterOp`, rollback-step-save.ts#rollbackStepSaves):
                   the record as rebuilt, its mark and its unsettled keys
                   dropped in one body. A refused or failed revert has none.
     FinishB       the save after the rollback, when the replay returned: every
                   step ended, or a first Ctrl-C left the rest unrun. No step is
                   in flight, so the keys of a revert that was not sent are
                   dropped (revert-write-marks.ts#settle); a failed one's stay.
     Kill          as above; nothing more is written.
     Deploy        a record AWS reports gone is dropped and created; a record
                   whose values differ from the template, or that names a key
                   unsettled, is updated to it; any other is left as it is.

   `cdkd rollback` map (Op = "cli", #9464; one journal segment whose failed ops
   are delete-first replacements that deleted the old resource, which the
   deploy's marker names; a nested child's revert is the same with its last
   save as the settle):
     CStart        a run starts; what it noted in memory is gone.
     CRecreate(r)  the failed op's re-create
                   (replay-failed-replaced-deleted.ts#recreateFailedReplacedDeleted);
                   the record still names the old one. A resource in Same keeps
                   its old physical id, so only the journal's stamp tells a re-run
                   it is restored (plan/failed-ops.ts#classifyFailedOp's
                   `skip-failed-noop`); a create sent for it while AWS holds a
                   copy collides. Unstamped, the re-run first reads the id
                   (recreated-copy-read.ts#readRecreatedCopy): a copy whose
                   identity the saved record holds is restored, any other
                   copy refuses the create. The create carries the op's journaled
                   token as a tag (recreate-marker.ts#withRecreateMarker).
     CAdopt(r)     a re-run finds the token on the live copy: an earlier run made
                   it and stopped before its save. It is completed, not created
                   (recreate-marker.ts#completeMarkedCopy), and CSave follows.
     CUntag(r)     the tag leaves once the journal's stamp or the saved identity
                   proves the copy without it
                   (recreate-marker.ts#removeRecreateMarker); it may never run.
     CSave(r)      the step's save: the record names the live copy; the id is
                   noted while the marker names it (replay-delete-marks.ts#noteRecreatedRecord).
                   For a resource in Same the journal stamp follows the landed save
                   (recreate-stamp.ts#journalRecreateStamp) and may not land.
     CRecognise(r) a re-run finds the record on the restored copy (the
                   `skip-failed-noop` arm, plan/failed-ops.ts#recreatedOwnRemoval) and
                   notes it once AWS reads it present (replay-failed-skips.ts#skipFailedNoop).
     COutsideDelete(r) between runs, an interrupted destroy deletes a restored
                   copy and stamps the record after the segment
                   (destroy-runner/unsettled-marker.ts#destroyMarkerNow).
     CDeployDelete(r) between runs, an interrupted deploy deletes a restored copy
                   (AWS may still read it present) and stamps it after the segment
                   (state/destroy-unsettled.ts#markerAfterRemovals), a held suspect included; the
                   rollback leaves it to the deploy's settle window.
     CMarkOther    the rollback's own delete of another resource moves the
                   marker's since past the segment, and no suspect's stamp.
     CStrip        the handled failed ops leave the journal; a noted one stays
                   (deferred-readers.ts#remainingAfterFailedReplay, nested-child-failed-ops.ts
                   via plan/delete-first.ts#keptAfterHandled's `settleAwaits`).
     CFail         another op of the segment failed: the marker is kept and the
                   segment stays (the automatic rollback's pin, #9227).
     CSettle       the save dropping the noted ids (replay.ts#settleRecreated;
                   the nested child's dropRecreated before its last save); a
                   save that does not land pops nothing.
     CPop          the segment's pop (recreatedCopiesSaver's pop; the parent's drop of
                   the child's journal).
     CKill, CRetry a kill at any point, then `cdkd rollback` again.

   Assumptions: the template declares every resource; an existence read is
   conclusive (an unreadable one refuses the deploy, which changes nothing);
   a resource a delete was sent for is gone at once, never "still deleting".
   A replacement never fails: a failed one's save keeps its mark unless a clean
   rollback reverted it, which the unit property test drives instead.

   Mode = "none" is main before #9194 for a destroy, before #9207 for a
   removal pass and before #9227 for a replacement (no marker); "flushOnly" writes B but not A, which a kill
   defeats; "finishClears" clears the marker at Finish over an abandoned
   delete. For Op = "rollback", "none" is main before #9242 (one save after the
   whole rollback); "stepOnly" saves after each step but marks nothing, which a
   kill between a send and its save defeats; "noOverlay" marks each delete but
   names no revert's keys unsettled, which a kill inside a revert defeats;
   "staleMark" is main before #9566 (a refused revert's keys stay unsettled);
   "stopMark" keeps the keys of the reverts a Ctrl-C left unrun;
   "dropSent" drops a sent and failed revert's keys too, which leaves a record AWS may not match.
   For Op = "cli", "none" is main before #9464 (no settle); "noStamp" is main
   before #9514 (a copy re-created under its old id is stamped nowhere, and its
   op leaves the journal before the settle); "popUnsaved" pops
   after a settle save that did not land; "strip" drops the re-created op from
   the journal before the settle, so a re-run has nothing left to settle;
   "carried" writes back a marker the settle emptied (a nested child's carried
   copy of the start state); "unread" notes a re-run's restored copy without
   reading it in AWS; "sinceGate" gates on the marker-wide since (later than
   the segment holds back every id), which a rollback's own later mark and a
   removal pass re-deleting a held suspect (keeping the old since) both
   defeat; "keepStamp" lets that re-delete keep the suspect's old stamp;
   "noRead" is main before #9548 (no read before an unstamped re-create, so a
   kill or a lost stamp after AWS's answer leads a re-run to create again); "none"
   and "noStamp" keep a kill out of the window between a re-create under the old
   id and its save. The read models a type
   whose record carries an identity AWS mints per copy; for any other the
   re-run still sends the create, which a held name refuses. The failed
   create may leave its own copy under the old id; "forwardRead" takes the
   identity it leaves in the record for a re-create's (main before #9548's
   `forwardCopyLeft` journal fact).
   "noMarker" is main before #9625 (no tag: a kill between a re-create under the
   old id and its save makes every re-run refuse the rollback's own copy);
   "adoptAny" takes any copy at the old id for the rollback's own; "untagFirst"
   may remove the tag before the step's save. "noIdentity" is "fixed" over a
   type whose record carries no AWS-minted identity, so only the stamp or the
   tag proves a copy; "untagSaved" removes that type's tag once the step's save
   landed, whether or not the stamp did. A create AWS refuses for its tag
   is sent again without it, and a type with no tag in its create call never has
   one: both behave as "noMarker" and are not modelled in "fixed".
   Op = "cliRev" is Op = "cli" with resource 1 a completed reversal
   (replay-reverse-replacement/finish.ts) instead of a failed op: never stripped,
   done on a re-run once its record names the old copy, and noted again only by
   its journal stamp, written after the first landed step save holding the restored
   record (reversal-stamp.ts#journalReversalStamp, replay-completed.ts's
   `skip-already-done` arm). "noRevStamp" is main before #9452 (no stamp: a re-run
   pops the segment with the mark kept). A kill or a failed write between that save
   and the stamp, and a restored record landing only in a save outside the replay's
   steps (marker, revert gate, in-update repoint, settle, closing), are not modelled: that re-run keeps the mark for the next deploy,
   as before #9452. A re-adopted old copy is never noted, on either run. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, Mode, Op

Res == 1..N

\* recNew[r]: the record names the replacement's successor; copy[r]: it exists.
\* Op = "rollback": done[r] the step ran, saved[r] its save landed; val[r] the
\* values AWS holds, recVal[r] the saved record's; unsettled: records naming
\* their keys unsettled.
\* Op = "cli": done[r] re-created in AWS, saved[r] the record names it;
\* journaled: failed ops left in the segment; noted: ids the run will settle.
VARIABLES aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew,
          done, saved, val, recVal, unsettled, outcome,
          journaled, segment, noted, runs, failedRun, stamp, sinceAfter,
          jStamp, collided, made, rvStamp, tagged
rbVars == <<done, saved, val, recVal, unsettled, outcome>>
\* jStamp: ops the journal stamps re-created; collided: a create sent over a live copy; made: this
\* run's creates and adoptions; tagged: copies carrying the op's token, never read while gone.
cliVars == <<journaled, segment, noted, runs, failedRun, stamp, sinceAfter, jStamp, collided, made, rvStamp, tagged>>
vars == <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew, rbVars, cliVars>>

CliRuns == 3

Del == {r \in Res : r % 2 = 1}
\* Op = "cli": the resource re-created under its old physical id.
IsCli == Op \in {"cli", "cliRev"}
Same == IF IsCli THEN {N} ELSE {}
\* Op = "cliRev": a completed reversal (a replacement's completed op), not a failed op.
Reversed == IF Op = "cliRev" THEN {1} ELSE {}
Rev == Res \ Del

\* The rollback modes that mark each delete and name each revert's keys unsettled.
Marks == Mode \in {"fixed", "staleMark", "stopMark", "dropSent"}

\* Op = "cli": the failed create may have left its own copy under the old id (provision-node.ts's
\* journaled `forwardCopyLeft`), whose identity the record may hold.
Init ==
  /\ aws \in {[r \in Res |-> IF IsCli THEN "gone" ELSE "live"]} \cup
            (IF IsCli THEN {[r \in Res |-> IF r \in Same THEN "live" ELSE "gone"]} ELSE {})
  /\ rec = [r \in Res |-> TRUE]
  /\ inFlight = {}
  /\ notGone = {}
  /\ marked = IsCli
  /\ suspect = IF IsCli THEN Res ELSE {}
  /\ phase = CASE Op = "destroy" -> "start"
              [] Op = "replace" -> "replacing"
              [] IsCli -> "cliStart"
              [] OTHER -> "rbStart"
  /\ journaled = IF IsCli THEN Res ELSE {}
  /\ segment = IsCli
  /\ noted = {}
  /\ runs = 0
  /\ failedRun = FALSE
  /\ stamp = [r \in Res |-> "before"]
  /\ sinceAfter = FALSE
  /\ jStamp = {}
  /\ rvStamp = {}
  /\ tagged = {}
  /\ collided = FALSE
  /\ made = {}
  /\ copy = [r \in Res |-> FALSE]
  /\ recNew = [r \in Res |-> FALSE]
  /\ done = [r \in Res |-> FALSE]
  \* "forwardRead" takes the identity that copy left in the record for a saved re-create.
  /\ saved = [r \in Res |-> Mode = "forwardRead" /\ r \in Same /\ aws[r] = "live"]
  /\ val = [r \in Res |-> "new"]
  /\ recVal = [r \in Res |-> "new"]
  /\ unsettled = {}
  /\ outcome = [r \in Res |-> "none"]

MarkAll ==
  /\ phase = "start"
  /\ phase' = "destroying"
  /\ IF Mode \in {"fixed", "finishClears"}
       THEN /\ marked' = TRUE /\ suspect' = Res
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

Send(r) ==
  /\ phase = "destroying"
  /\ rec[r] /\ r \notin inFlight /\ aws[r] = "live"
  /\ inFlight' = inFlight \cup {r}
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

Settle(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ rec' = [rec EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<aws, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

Abandon(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ notGone' = notGone \cup {r}
  /\ UNCHANGED <<aws, rec, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

Kill ==
  /\ phase \in {"start", "destroying", "replacing", "rbStart", "rollingBack"}
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew, rbVars>>
  /\ UNCHANGED cliVars

ForceQuit ==
  /\ phase = "destroying"
  /\ phase' = "stopped"
  /\ IF Mode # "none"
       THEN \/ /\ marked' = (inFlight \cup notGone # {})
               /\ suspect' = inFlight \cup notGone
            \/ UNCHANGED <<marked, suspect>>
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

Finish ==
  /\ phase = "destroying"
  /\ inFlight = {}
  /\ phase' = "stopped"
  /\ IF Mode \in {"fixed", "flushOnly"}
       THEN /\ marked' = (notGone # {}) /\ suspect' = notGone
       ELSE /\ marked' = FALSE /\ suspect' = {}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

MarkR(r) ==
  /\ phase = "replacing" /\ Mode = "fixed"
  /\ ~recNew[r] /\ r \notin suspect
  /\ marked' = TRUE
  /\ suspect' = suspect \cup {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

SendR(r) ==
  /\ phase = "replacing"
  /\ ~recNew[r] /\ aws[r] = "live"
  /\ Mode = "fixed" => r \in suspect
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

CreateR(r) ==
  /\ phase = "replacing"
  /\ aws[r] = "gone" /\ ~copy[r]
  /\ copy' = [copy EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

SaveR(r) ==
  /\ phase = "replacing"
  /\ copy[r] /\ ~recNew[r]
  /\ recNew' = [recNew EXCEPT ![r] = TRUE]
  /\ suspect' = suspect \ {r}
  /\ marked' = (suspect \ {r} # {})
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

FinishR ==
  /\ phase = "replacing"
  /\ \A r \in Res : recNew[r]
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>
  /\ UNCHANGED rbVars
  /\ UNCHANGED cliVars

BeginB ==
  /\ phase = "rbStart"
  /\ phase' = "rollingBack"
  /\ unsettled' = IF Marks THEN Rev ELSE {}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>
  /\ UNCHANGED <<done, saved, val, recVal, outcome>>
  /\ UNCHANGED cliVars

MarkB(r) ==
  /\ phase = "rollingBack" /\ (Marks \/ Mode = "noOverlay")
  /\ r \in Del /\ ~done[r] /\ r \notin suspect
  /\ marked' = TRUE
  /\ suspect' = suspect \cup {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy, recNew, rbVars>>
  /\ UNCHANGED cliVars

SendB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Del /\ ~done[r]
  /\ (Marks \/ Mode = "noOverlay") => r \in suspect
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, val, recVal, unsettled, outcome>>
  /\ UNCHANGED cliVars

RevertB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Rev /\ ~done[r]
  /\ val' = [val EXCEPT ![r] = "old"]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ outcome' = [outcome EXCEPT ![r] = "reverted"]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, recVal, unsettled>>
  /\ UNCHANGED cliVars

RefuseB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Rev /\ ~done[r]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ outcome' = [outcome EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, val, recVal, unsettled>>
  /\ UNCHANGED cliVars

FailB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Rev /\ ~done[r]
  /\ \E v \in {"new", "old"} : val' = [val EXCEPT ![r] = v]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ outcome' = [outcome EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, recVal, unsettled>>
  /\ UNCHANGED cliVars

\* The marks the save after the rollback still writes.
KeptMark(r) ==
  \/ outcome[r] = "failed" /\ Mode # "dropSent"
  \/ outcome[r] = "refused" /\ Mode = "staleMark"
  \/ outcome[r] = "none" /\ Mode \in {"staleMark", "stopMark"}

SaveB(r) ==
  /\ phase = "rollingBack" /\ (Marks \/ Mode \in {"stepOnly", "noOverlay"})
  /\ done[r] /\ ~saved[r] /\ outcome[r] \notin {"refused", "failed"}
  /\ saved' = [saved EXCEPT ![r] = TRUE]
  /\ rec' = IF r \in Del THEN [rec EXCEPT ![r] = FALSE] ELSE rec
  /\ recVal' = IF r \in Rev THEN [recVal EXCEPT ![r] = "old"] ELSE recVal
  /\ suspect' = suspect \ {r}
  /\ marked' = (suspect \ {r} # {})
  /\ unsettled' = unsettled \ {r}
  /\ UNCHANGED <<aws, inFlight, notGone, phase, copy, recNew, done, val, outcome>>
  /\ UNCHANGED cliVars

FinishB ==
  /\ phase = "rollingBack"
  /\ phase' = "stopped"
  /\ rec' = [r \in Res |-> r \notin Del \/ ~done[r]]
  /\ recVal' = [r \in Res |-> IF outcome[r] = "reverted" THEN "old" ELSE recVal[r]]
  /\ saved' = [r \in Res |-> TRUE]
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ unsettled' = {r \in unsettled : KeptMark(r)}
  /\ UNCHANGED <<aws, inFlight, notGone, copy, recNew, done, val, outcome>>
  /\ UNCHANGED cliVars

\* The template reverts any replacement; a record naming the successor is
\* replaced back, so it ends live as any re-created record does. Every
\* resource the next deploy creates or updates holds the template's values.
Deploy ==
  /\ phase = "stopped"
  /\ LET dropped == IF marked
                      THEN {r \in suspect : rec[r] /\ ~recNew[r] /\ aws[r] = "gone"}
                      ELSE {}
         kept == {r \in Res : rec[r] /\ ~recNew[r] /\ r \notin dropped}
     IN /\ aws' = [r \in Res |-> IF r \in kept THEN aws[r] ELSE "live"]
        /\ rec' = [r \in Res |-> TRUE]
        /\ val' = [r \in Res |->
                     IF r \notin kept \/ recVal[r] # "new" \/ r \in unsettled
                       THEN "new" ELSE val[r]]
  /\ inFlight' = {}
  /\ notGone' = {}
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ phase' = "deployed"
  /\ copy' = [r \in Res |-> FALSE]
  /\ recNew' = [r \in Res |-> FALSE]
  /\ UNCHANGED <<done, saved, recVal, unsettled, outcome>>
  /\ UNCHANGED cliVars

Done ==
  /\ phase = "deployed"
  /\ UNCHANGED vars

\* Modes with the read before an unstamped re-create under the old id (#9548).
ReadsFirst == Mode \notin {"none", "noStamp", "noRead"}
\* Modes whose re-create carries the journaled token (#9625).
Tags == Mode \in {"fixed", "untagFirst", "noIdentity", "untagSaved"}
\* Modes over a type cdkd records no AWS identity for: a saved record cannot tell its copy apart.
NoIdentity == Mode \in {"noIdentity", "untagSaved"}

cliRest == <<rec, inFlight, notGone, copy, recNew, val, recVal, unsettled, outcome, jStamp, collided, made, rvStamp, tagged>>
cliAws == <<rec, inFlight, notGone, copy, recNew, val, recVal, unsettled, outcome, jStamp, collided, rvStamp, tagged>>

\* What a run reads to know the copy is restored: the record's new id, or under its old id the stamp
\* or, with the read, AWS holding the copy whose identity the saved record names.
Restored(r) ==
  IF r \in Same
    THEN r \in jStamp \/ (ReadsFirst /\ ~NoIdentity /\ saved[r] /\ aws[r] \in {"live", "deleting"})
    ELSE saved[r]
\* The record names a copy the rollback re-created.
RecNamesCopy(r) == IF r \in Same THEN done[r] ELSE saved[r]

\* Whether a re-run notes a restored copy: the failed deploy's own mark (none written after its
\* segment) and a copy AWS reads present; a copy still deleting reads present too, as readSuspect
\* reads present.
Recognisable(r) ==
  CASE Mode = "unread" -> TRUE
    [] Mode = "sinceGate" -> ~sinceAfter /\ aws[r] \in {"live", "deleting"}
    [] OTHER -> stamp[r] = "before" /\ aws[r] \in {"live", "deleting"}

\* A completed reversal is recognised only by its journal stamp (reversal-stamp.ts#journalReversalStamp).
Notable(r) == Mode # "none" /\ r \in suspect /\ Recognisable(r) /\ (r \in Reversed => r \in rvStamp)

CStart ==
  /\ phase = "cliStart"
  /\ phase' = "cliRun"
  /\ runs' = runs + 1
  /\ noted' = {}
  /\ made' = {}
  /\ failedRun' = FALSE
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, done, saved, journaled, segment, cliAws>>

CRecreate(r) ==
  /\ phase = "cliRun"
  /\ r \in journaled /\ ~Restored(r) /\ r \notin made
  \* Under a new id the create never meets the copy an earlier run made; under the old one the read
  \* refuses it over any copy.
  /\ (r \notin Same \/ ReadsFirst) => aws[r] = "gone"
  /\ IF aws[r] = "gone"
       THEN /\ aws' = [aws EXCEPT ![r] = "live"]
            /\ done' = [done EXCEPT ![r] = TRUE]
            /\ made' = made \cup {r}
            /\ UNCHANGED collided
       ELSE /\ collided' = TRUE
            /\ UNCHANGED <<aws, done, made>>
  /\ tagged' = IF r \in Same /\ Tags THEN tagged \cup {r} ELSE tagged
  /\ UNCHANGED <<marked, suspect, phase, saved, journaled, segment, noted, runs, failedRun,
                 stamp, sinceAfter, jStamp, rvStamp, rec, inFlight, notGone, copy, recNew, val, recVal,
                 unsettled, outcome>>

CAdopt(r) ==
  /\ phase = "cliRun"
  /\ r \in journaled \cap Same /\ ~Restored(r) /\ r \notin made
  /\ aws[r] = "live" /\ (r \in tagged \/ Mode = "adoptAny")
  /\ made' = made \cup {r}
  /\ UNCHANGED <<marked, suspect, phase, aws, done, saved, journaled, segment, noted, runs, failedRun,
                 stamp, sinceAfter, cliAws>>

CUntag(r) ==
  /\ phase = "cliRun" /\ r \in tagged
  /\ Restored(r) \/ Mode = "untagFirst" \/ (Mode = "untagSaved" /\ saved[r])
  /\ tagged' = tagged \ {r}
  /\ UNCHANGED <<marked, suspect, phase, aws, done, saved, journaled, segment, noted, runs, failedRun,
                 stamp, sinceAfter, jStamp, rvStamp, rec, inFlight, notGone, copy, recNew, val, recVal,
                 unsettled, outcome, collided, made>>

CSave(r) ==
  /\ phase = "cliRun"
  /\ r \in journaled /\ (done[r] \/ (Mode = "adoptAny" /\ r \in made))
  \* A copy only the tag proved is saved and stamped again.
  /\ ~saved[r] \/ (NoIdentity /\ r \in made /\ ~Restored(r))
  \* Under its old id the record already names the copy: only this run's create has a step to save.
  /\ r \in Same => r \in made
  /\ saved' = [saved EXCEPT ![r] = TRUE]
  /\ noted' = IF Mode # "none" /\ r \in suspect THEN noted \cup {r} ELSE noted
  /\ \E landed \in BOOLEAN :
       jStamp' = IF r \in Same /\ Mode \notin {"none", "noStamp"} /\ landed
                   THEN jStamp \cup {r} ELSE jStamp
  /\ rvStamp' = IF r \in Reversed /\ Mode # "noRevStamp" THEN rvStamp \cup {r} ELSE rvStamp
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, phase, done, journaled, segment, runs, failedRun,
                 rec, inFlight, notGone, copy, recNew, val, recVal, unsettled, outcome, collided, made, tagged>>

CRecognise(r) ==
  /\ phase = "cliRun" /\ Mode # "none"
  /\ r \in journaled /\ Restored(r) /\ r \notin noted
  /\ Notable(r)
  /\ noted' = noted \cup {r}
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, phase, done, saved, journaled, segment, runs, failedRun, cliRest>>

CFail ==
  /\ phase = "cliRun" /\ ~failedRun
  /\ failedRun' = TRUE
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, phase, done, saved, journaled, segment, runs, noted, cliRest>>

CStrip ==
  /\ phase = "cliRun"
  /\ \A r \in journaled :
       /\ Restored(r) \/ (r \in Same /\ saved[r])
       /\ Notable(r) => r \in noted
  /\ phase' = "cliStripped"
  \* A completed op is never stripped: it stays until the pop.
  /\ journaled' = (journaled \cap Reversed) \cup
                   CASE Mode \in {"fixed", "popUnsaved", "carried", "sinceGate", "keepStamp", "unread",
                                  "noRevStamp", "noRead", "forwardRead",
                                  "noMarker", "adoptAny", "untagFirst", "noIdentity", "untagSaved"}
                        -> {r \in journaled : r \in noted}
                     [] Mode = "noStamp" -> {r \in journaled : r \in noted /\ r \notin Same}
                     [] OTHER -> {}
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, done, saved, segment, runs, noted, failedRun, cliRest>>

\* `landed`: whether the settle's save landed; the pop follows it.
CSettle ==
  /\ phase = "cliStripped" /\ ~failedRun
  /\ \E landed \in BOOLEAN :
       LET dropped == suspect \ noted
           settled == IF ~landed \/ Mode = "none" \/ (Mode = "carried" /\ dropped = {})
                        THEN suspect ELSE dropped
       IN /\ suspect' = settled
          /\ marked' = (settled # {})
          /\ phase' = IF landed \/ Mode \in {"none", "popUnsaved"} THEN "cliPopping" ELSE "cliStopped"
  /\ UNCHANGED <<aws, done, saved, cliVars, cliRest>>

CPop ==
  /\ phase = "cliPopping"
  /\ phase' = "cliStopped"
  /\ segment' = FALSE
  /\ journaled' = {}
  /\ UNCHANGED <<stamp, sinceAfter, aws, marked, suspect, done, saved, runs, noted, failedRun, cliRest>>

CEndFailed ==
  /\ phase = "cliStripped" /\ failedRun
  /\ phase' = "cliStopped"
  /\ UNCHANGED <<aws, marked, suspect, done, saved, cliVars, cliRest>>

\* "none" and "noStamp": not between a re-create under the old id and its step's save.
CKill ==
  /\ phase \in {"cliRun", "cliStripped", "cliPopping"}
  /\ Mode \in {"none", "noStamp"} => \A r \in Same : r \in made => saved[r]
  /\ phase' = "cliStopped"
  /\ UNCHANGED <<aws, marked, suspect, done, saved, cliVars, cliRest>>

COutsideDelete(r) ==
  /\ phase = "cliStopped" /\ segment
  /\ RecNamesCopy(r) /\ aws[r] = "live"
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ suspect' = suspect \cup {r}
  /\ marked' = TRUE
  /\ stamp' = [stamp EXCEPT ![r] = "after"]
  /\ sinceAfter' = TRUE
  /\ UNCHANGED <<phase, done, saved, journaled, segment, noted, runs, failedRun, cliRest>>

CDeployDelete(r) ==
  /\ phase = "cliStopped" /\ segment
  /\ RecNamesCopy(r) /\ aws[r] = "live"
  /\ aws' = [aws EXCEPT ![r] = "deleting"]
  /\ suspect' = suspect \cup {r}
  /\ marked' = TRUE
  \* A removal pass's flush over a held suspect writes back the marker's since.
  /\ sinceAfter' = (sinceAfter \/ r \notin suspect)
  /\ stamp' = IF Mode = "keepStamp" /\ r \in suspect THEN stamp ELSE [stamp EXCEPT ![r] = "after"]
  /\ UNCHANGED <<phase, done, saved, journaled, segment, noted, runs, failedRun, cliRest>>

\* The rollback deletes another resource it marks first: the marker's since moves past the
\* segment, no stamp of these suspects does.
CMarkOther ==
  /\ phase = "cliRun" /\ ~sinceAfter
  /\ sinceAfter' = TRUE
  /\ UNCHANGED <<aws, marked, suspect, phase, done, saved, journaled, segment, noted, runs, failedRun, stamp, cliRest>>

CRetry ==
  /\ phase = "cliStopped" /\ segment /\ runs < CliRuns
  /\ phase' = "cliStart"
  /\ UNCHANGED <<aws, marked, suspect, done, saved, cliVars, cliRest>>

CDone ==
  /\ phase = "cliStopped"
  /\ UNCHANGED vars

Next ==
  \/ MarkAll \/ Kill \/ ForceQuit \/ Finish \/ FinishR \/ Deploy \/ Done
  \/ CStart \/ CFail \/ CMarkOther \/ CStrip \/ CSettle \/ CPop \/ CEndFailed \/ CKill \/ CRetry \/ CDone
  \/ \E r \in Res : CRecreate(r) \/ CAdopt(r) \/ CUntag(r) \/ CSave(r) \/ CRecognise(r) \/ COutsideDelete(r) \/ CDeployDelete(r)
  \/ \E r \in Res : Send(r) \/ Settle(r) \/ Abandon(r)
  \/ \E r \in Res : MarkR(r) \/ SendR(r) \/ CreateR(r) \/ SaveR(r)
  \/ BeginB \/ FinishB
  \/ \E r \in Res : MarkB(r) \/ SendB(r) \/ RevertB(r) \/ RefuseB(r) \/ FailB(r) \/ SaveB(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in [Res -> {"live", "gone", "deleting"}]
  /\ rec \in [Res -> BOOLEAN]
  /\ inFlight \subseteq Res
  /\ notGone \subseteq Res
  /\ marked \in BOOLEAN
  /\ suspect \subseteq Res
  /\ phase \in {"start", "destroying", "replacing", "rbStart", "rollingBack", "stopped", "deployed",
                "cliStart", "cliRun", "cliStripped", "cliPopping", "cliStopped"}
  /\ copy \in [Res -> BOOLEAN]
  /\ recNew \in [Res -> BOOLEAN]
  /\ done \in [Res -> BOOLEAN]
  /\ saved \in [Res -> BOOLEAN]
  /\ val \in [Res -> {"new", "old"}]
  /\ recVal \in [Res -> {"new", "old"}]
  /\ unsettled \subseteq Res
  /\ outcome \in [Res -> {"none", "reverted", "refused", "failed"}]
  /\ journaled \subseteq Res
  /\ segment \in BOOLEAN
  /\ noted \subseteq Res
  /\ runs \in 0..CliRuns
  /\ failedRun \in BOOLEAN
  /\ stamp \in [Res -> {"before", "after"}]
  /\ sinceAfter \in BOOLEAN
  /\ jStamp \subseteq Res
  /\ rvStamp \subseteq Res
  /\ collided \in BOOLEAN
  /\ made \subseteq Res
  /\ tagged \subseteq Res

\* A record naming a gone resource is always a suspect while the run is
\* stopped: the deploy can find it.
GoneRecordSuspect ==
  phase = "stopped" =>
    \A r \in Res : (rec[r] /\ ~recNew[r] /\ aws[r] = "gone") => (marked /\ r \in suspect)

\* After the deploy every resource its state records exists in AWS and holds
\* the template's values.
DeployConverges ==
  phase = "deployed" => \A r \in Res : rec[r] => (aws[r] = "live" /\ val[r] = "new")

\* A revert that was not sent, refused or never run, leaves no key unsettled once the save after
\* the rollback landed: the next deploy would send a value the state may hold only masked.
UnsentUnmarked ==
  \A r \in Rev : (outcome[r] \in {"none", "refused"} /\ saved[r]) => r \notin unsettled

\* Op = "cli": once the segment is popped, the marker names no record that
\* names a resource the rollback re-created.
NoStaleSuspect ==
  (phase = "cliStopped" /\ ~segment) =>
    \A r \in Res : ~(RecNamesCopy(r) /\ aws[r] = "live" /\ r \in suspect /\ stamp[r] = "before")

\* Op = "cli": no run sends a create for a resource whose copy AWS already holds.
NoCreateOverLive == ~collided

\* Op = "cli": a popped segment's op under its old id was restored by a rollback's own create.
RestoredByRollback == (IsCli /\ phase = "cliStopped" /\ ~segment) => \A r \in Same : done[r]

\* Op = "cli": a re-run recognises a copy an earlier run re-created under the old id, wherever that
\* run stopped, and so never refuses it.
OwnCopyRecognised ==
  phase = "cliRun" =>
    \A r \in Same \cap journaled :
      (done[r] /\ aws[r] = "live" /\ r \notin made) => (Restored(r) \/ r \in tagged)

\* Op = "cli": a record naming a deleted resource is always a suspect, so a
\* settle drops only what the rollback re-created.
GoneRecordStaysSuspect ==
  IsCli => \A r \in Res : aws[r] # "live" => r \in suspect
===========================================================================
