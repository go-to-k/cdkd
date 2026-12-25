----------------------- MODULE CdkdDestroyInterrupt ------------------------
(* go-to-k/cdkd#9194, #9207, #9227. `cdkd destroy`, and a deploy's cleanup pass
   deleting the resources removed from its template, drop a resource's record
   only after its delete returns; a deploy replacing a resource by deleting the
   old one before its successor's record is saved (Op = "replace") rewrites the
   record only after the successor exists. A force-quit (the second Ctrl-C) or a kill
   while a delete is in flight leaves the record of a resource AWS already
   deleted; the next `cdkd deploy`, whose template declares it (a removal added
   back), must not read that record as a live, unchanged resource.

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

   Assumptions: the template declares every resource; an existence read is
   conclusive (an unreadable one refuses the deploy, which changes nothing);
   a resource a delete was sent for is gone at once, never "still deleting".
   A replacement never fails: a failed one's save keeps its mark unless a clean
   rollback reverted it, which the unit property test drives instead.

   Mode = "none" is main before #9194 for a destroy, before #9207 for a
   removal pass and before #9227 for a replacement (no marker); "flushOnly" writes B but not A, which a kill
   defeats; "finishClears" clears the marker at Finish over an abandoned
   delete. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, Mode, Op

Res == 1..N

\* recNew[r]: the record names the replacement's successor; copy[r]: it exists.
VARIABLES aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew
vars == <<aws, rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>

Init ==
  /\ aws = [r \in Res |-> "live"]
  /\ rec = [r \in Res |-> TRUE]
  /\ inFlight = {}
  /\ notGone = {}
  /\ marked = FALSE
  /\ suspect = {}
  /\ phase = IF Op = "destroy" THEN "start" ELSE "replacing"
  /\ copy = [r \in Res |-> FALSE]
  /\ recNew = [r \in Res |-> FALSE]

MarkAll ==
  /\ phase = "start"
  /\ phase' = "destroying"
  /\ IF Mode \in {"fixed", "finishClears"}
       THEN /\ marked' = TRUE /\ suspect' = Res
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>

Send(r) ==
  /\ phase = "destroying"
  /\ rec[r] /\ r \notin inFlight /\ aws[r] = "live"
  /\ inFlight' = inFlight \cup {r}
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, notGone, marked, suspect, phase, copy, recNew>>

Settle(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ rec' = [rec EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<aws, notGone, marked, suspect, phase, copy, recNew>>

Abandon(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ notGone' = notGone \cup {r}
  /\ UNCHANGED <<aws, rec, marked, suspect, phase, copy, recNew>>

Kill ==
  /\ phase \in {"start", "destroying", "replacing"}
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>

ForceQuit ==
  /\ phase = "destroying"
  /\ phase' = "stopped"
  /\ IF Mode # "none"
       THEN \/ /\ marked' = (inFlight \cup notGone # {})
               /\ suspect' = inFlight \cup notGone
            \/ UNCHANGED <<marked, suspect>>
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>

Finish ==
  /\ phase = "destroying"
  /\ inFlight = {}
  /\ phase' = "stopped"
  /\ IF Mode \in {"fixed", "flushOnly"}
       THEN /\ marked' = (notGone # {}) /\ suspect' = notGone
       ELSE /\ marked' = FALSE /\ suspect' = {}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, copy, recNew>>

MarkR(r) ==
  /\ phase = "replacing" /\ Mode = "fixed"
  /\ ~recNew[r] /\ r \notin suspect
  /\ marked' = TRUE
  /\ suspect' = suspect \cup {r}
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy, recNew>>

SendR(r) ==
  /\ phase = "replacing"
  /\ ~recNew[r] /\ aws[r] = "live"
  /\ Mode = "fixed" => r \in suspect
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, inFlight, notGone, marked, suspect, phase, copy, recNew>>

CreateR(r) ==
  /\ phase = "replacing"
  /\ aws[r] = "gone" /\ ~copy[r]
  /\ copy' = [copy EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, phase, recNew>>

SaveR(r) ==
  /\ phase = "replacing"
  /\ copy[r] /\ ~recNew[r]
  /\ recNew' = [recNew EXCEPT ![r] = TRUE]
  /\ suspect' = suspect \ {r}
  /\ marked' = (suspect \ {r} # {})
  /\ UNCHANGED <<aws, rec, inFlight, notGone, phase, copy>>

FinishR ==
  /\ phase = "replacing"
  /\ \A r \in Res : recNew[r]
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, notGone, marked, suspect, copy, recNew>>

\* The template reverts any replacement; a record naming the successor is
\* replaced back, so it ends live as any re-created record does.
Deploy ==
  /\ phase = "stopped"
  /\ LET dropped == IF marked
                      THEN {r \in suspect : rec[r] /\ ~recNew[r] /\ aws[r] = "gone"}
                      ELSE {}
         kept == {r \in Res : rec[r] /\ ~recNew[r] /\ r \notin dropped}
     IN /\ aws' = [r \in Res |-> IF r \in kept THEN aws[r] ELSE "live"]
        /\ rec' = [r \in Res |-> TRUE]
  /\ inFlight' = {}
  /\ notGone' = {}
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ phase' = "deployed"
  /\ copy' = [r \in Res |-> FALSE]
  /\ recNew' = [r \in Res |-> FALSE]

Done ==
  /\ phase = "deployed"
  /\ UNCHANGED vars

Next ==
  \/ MarkAll \/ Kill \/ ForceQuit \/ Finish \/ FinishR \/ Deploy \/ Done
  \/ \E r \in Res : Send(r) \/ Settle(r) \/ Abandon(r)
  \/ \E r \in Res : MarkR(r) \/ SendR(r) \/ CreateR(r) \/ SaveR(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in [Res -> {"live", "gone"}]
  /\ rec \in [Res -> BOOLEAN]
  /\ inFlight \subseteq Res
  /\ notGone \subseteq Res
  /\ marked \in BOOLEAN
  /\ suspect \subseteq Res
  /\ phase \in {"start", "destroying", "replacing", "stopped", "deployed"}
  /\ copy \in [Res -> BOOLEAN]
  /\ recNew \in [Res -> BOOLEAN]

\* A record naming a gone resource is always a suspect while the run is
\* stopped: the deploy can find it.
GoneRecordSuspect ==
  phase = "stopped" =>
    \A r \in Res : (rec[r] /\ ~recNew[r] /\ aws[r] = "gone") => (marked /\ r \in suspect)

\* After the deploy every resource its state records exists in AWS.
DeployConverges ==
  phase = "deployed" => \A r \in Res : rec[r] => aws[r] = "live"
===========================================================================
