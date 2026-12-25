----------------------- MODULE CdkdDestroyInterrupt ------------------------
(* go-to-k/cdkd#9194, #9207, #9227, #9242. `cdkd destroy`, and a deploy's cleanup pass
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
     src/deployment/rollback-executor/revert-write-marks.ts
     src/deployment/deploy-engine/rollback/step-saves.ts
     src/deployment/deploy-engine/rollback/perform.ts
     src/deployment/deploy-engine/execute/rollback-step-save.ts
     src/cli/commands/diff-recursive/unsettled-suspects.ts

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
     Deploy        the next deploy (destroy-unsettled.ts#reconcileDestroyUnsettled):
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
     RefuseB(r)    the revert fails before its update is sent: AWS and the
                   record keep the deploy's values, and later saves do not
                   name its keys (revert-write-marks.ts#RevertWriteMarks).
     SaveB(r)      the step's save (`afterOp`, rollback-step-save.ts#rollbackStepSaves):
                   the record as rebuilt, its mark and its unsettled keys
                   dropped in one body.
     FinishB       the save after the rollback, when every step ran.
     Kill          as above; nothing more is written.
     Deploy        a record AWS reports gone is dropped and created; a record
                   whose values differ from the template, or that names a key
                   unsettled, is updated to it; any other is left as it is.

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
   names no revert's keys unsettled, which a kill inside a revert defeats. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, Mode, Op

Res == 1..N

\* recNew[r]: the record names the replacement's successor; copy[r]: it exists.
\* Op = "rollback": done[r] the step ran, saved[r] its save landed; val[r] the
\* values AWS holds, recVal[r] the saved record's; unsettled: records naming
\* their keys unsettled.
VARIABLES aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew,
          done, saved, val, recVal, unsettled
rbVars == <<done, saved, val, recVal, unsettled>>
vars == <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew, rbVars>>

Del == {r \in Res : r % 2 = 1}
Rev == Res \ Del

Init ==
  /\ aws = [r \in Res |-> "live"]
  /\ rec = [r \in Res |-> TRUE]
  /\ inFlight = {}
  /\ notGone = {}
  /\ marked = FALSE
  /\ suspect = {}
  /\ phase = CASE Op = "destroy" -> "start"
              [] Op = "replace" -> "replacing"
              [] OTHER -> "rbStart"
  /\ copy = [r \in Res |-> FALSE]
  /\ recNew = [r \in Res |-> FALSE]
  /\ done = [r \in Res |-> FALSE]
  /\ saved = [r \in Res |-> FALSE]
  /\ val = [r \in Res |-> "new"]
  /\ recVal = [r \in Res |-> "new"]
  /\ unsettled = {}

MarkAll ==
  /\ phase = "start"
  /\ phase' = "destroying"
  /\ IF Mode \in {"fixed", "finishClears"}
       THEN /\ marked' = TRUE /\ suspect' = Res
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>
  /\ UNCHANGED rbVars

Send(r) ==
  /\ phase = "destroying"
  /\ rec[r] /\ r \notin inFlight /\ aws[r] = "live"
  /\ inFlight' = inFlight \cup {r}
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars

Settle(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ rec' = [rec EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<aws, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars

Abandon(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ notGone' = notGone \cup {r}
  /\ UNCHANGED <<aws, rec, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars

Kill ==
  /\ phase \in {"start", "destroying", "replacing", "rbStart", "rollingBack"}
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew, rbVars>>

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

Finish ==
  /\ phase = "destroying"
  /\ inFlight = {}
  /\ phase' = "stopped"
  /\ IF Mode \in {"fixed", "flushOnly"}
       THEN /\ marked' = (notGone # {}) /\ suspect' = notGone
       ELSE /\ marked' = FALSE /\ suspect' = {}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>
  /\ UNCHANGED rbVars

MarkR(r) ==
  /\ phase = "replacing" /\ Mode = "fixed"
  /\ ~recNew[r] /\ r \notin suspect
  /\ marked' = TRUE
  /\ suspect' = suspect \cup {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy, recNew>>
  /\ UNCHANGED rbVars

SendR(r) ==
  /\ phase = "replacing"
  /\ ~recNew[r] /\ aws[r] = "live"
  /\ Mode = "fixed" => r \in suspect
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED rbVars

CreateR(r) ==
  /\ phase = "replacing"
  /\ aws[r] = "gone" /\ ~copy[r]
  /\ copy' = [copy EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, recNew>>
  /\ UNCHANGED rbVars

SaveR(r) ==
  /\ phase = "replacing"
  /\ copy[r] /\ ~recNew[r]
  /\ recNew' = [recNew EXCEPT ![r] = TRUE]
  /\ suspect' = suspect \ {r}
  /\ marked' = (suspect \ {r} # {})
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy>>
  /\ UNCHANGED rbVars

FinishR ==
  /\ phase = "replacing"
  /\ \A r \in Res : recNew[r]
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>
  /\ UNCHANGED rbVars

BeginB ==
  /\ phase = "rbStart"
  /\ phase' = "rollingBack"
  /\ unsettled' = IF Mode = "fixed" THEN Rev ELSE {}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>
  /\ UNCHANGED <<done, saved, val, recVal>>

MarkB(r) ==
  /\ phase = "rollingBack" /\ Mode \in {"fixed", "noOverlay"}
  /\ r \in Del /\ ~done[r] /\ r \notin suspect
  /\ marked' = TRUE
  /\ suspect' = suspect \cup {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy, recNew, rbVars>>

SendB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Del /\ ~done[r]
  /\ Mode \in {"fixed", "noOverlay"} => r \in suspect
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, val, recVal, unsettled>>

RevertB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Rev /\ ~done[r]
  /\ val' = [val EXCEPT ![r] = "old"]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<saved, recVal, unsettled>>

RefuseB(r) ==
  /\ phase = "rollingBack"
  /\ r \in Rev /\ ~done[r]
  /\ done' = [done EXCEPT ![r] = TRUE]
  /\ saved' = [saved EXCEPT ![r] = TRUE]
  /\ unsettled' = unsettled \ {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>
  /\ UNCHANGED <<val, recVal>>

SaveB(r) ==
  /\ phase = "rollingBack" /\ Mode \in {"fixed", "stepOnly", "noOverlay"}
  /\ done[r] /\ ~saved[r]
  /\ saved' = [saved EXCEPT ![r] = TRUE]
  /\ rec' = IF r \in Del THEN [rec EXCEPT ![r] = FALSE] ELSE rec
  /\ recVal' = IF r \in Rev THEN [recVal EXCEPT ![r] = "old"] ELSE recVal
  /\ suspect' = suspect \ {r}
  /\ marked' = (suspect \ {r} # {})
  /\ unsettled' = unsettled \ {r}
  /\ UNCHANGED <<aws, inFlight, notGone, phase, copy, recNew, done, val>>

FinishB ==
  /\ phase = "rollingBack"
  /\ \A r \in Res : done[r]
  /\ phase' = "stopped"
  /\ rec' = [r \in Res |-> r \notin Del]
  /\ recVal' = [r \in Res |-> IF r \in Rev THEN val[r] ELSE recVal[r]]
  /\ saved' = [r \in Res |-> TRUE]
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ unsettled' = {}
  /\ UNCHANGED <<aws, inFlight, notGone, copy, recNew, done, val>>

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
  /\ UNCHANGED <<done, saved, recVal, unsettled>>

Done ==
  /\ phase = "deployed"
  /\ UNCHANGED vars

Next ==
  \/ MarkAll \/ Kill \/ ForceQuit \/ Finish \/ FinishR \/ Deploy \/ Done
  \/ \E r \in Res : Send(r) \/ Settle(r) \/ Abandon(r)
  \/ \E r \in Res : MarkR(r) \/ SendR(r) \/ CreateR(r) \/ SaveR(r)
  \/ BeginB \/ FinishB
  \/ \E r \in Res : MarkB(r) \/ SendB(r) \/ RevertB(r) \/ RefuseB(r) \/ SaveB(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in [Res -> {"live", "gone"}]
  /\ rec \in [Res -> BOOLEAN]
  /\ inFlight \subseteq Res
  /\ notGone \subseteq Res
  /\ marked \in BOOLEAN
  /\ suspect \subseteq Res
  /\ phase \in {"start", "destroying", "replacing", "rbStart", "rollingBack", "stopped", "deployed"}
  /\ copy \in [Res -> BOOLEAN]
  /\ recNew \in [Res -> BOOLEAN]
  /\ done \in [Res -> BOOLEAN]
  /\ saved \in [Res -> BOOLEAN]
  /\ val \in [Res -> {"new", "old"}]
  /\ recVal \in [Res -> {"new", "old"}]
  /\ unsettled \subseteq Res

\* A record naming a gone resource is always a suspect while the run is
\* stopped: the deploy can find it.
GoneRecordSuspect ==
  phase = "stopped" =>
    \A r \in Res : (rec[r] /\ ~recNew[r] /\ aws[r] = "gone") => (marked /\ r \in suspect)

\* After the deploy every resource its state records exists in AWS and holds
\* the template's values.
DeployConverges ==
  phase = "deployed" => \A r \in Res : rec[r] => (aws[r] = "live" /\ val[r] = "new")
===========================================================================
