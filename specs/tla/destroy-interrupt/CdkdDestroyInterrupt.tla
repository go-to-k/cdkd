----------------------- MODULE CdkdDestroyInterrupt ------------------------
(* go-to-k/cdkd#9194. `cdkd destroy` drops a resource's record only after its
   delete returns. A force-quit (the second Ctrl-C) or a kill while a delete
   is in flight leaves the record of a resource AWS already deleted; the next
   `cdkd deploy` must not read that record as a live, unchanged resource.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/under-lock.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/unsettled-marker.ts
     src/cli/commands/stack-lock-guard.ts
     src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts

   Code map:
     MarkAll       write A: the save of `destroyUnsettled` (every record
                   suspect) before the first delete (under-lock.ts#destroyStackUnderLock).
     Send(r)       a delete dispatched (delete-resource.ts#deleteStackResource:
                   deleteProgress.inFlight); AWS takes it at once (the worst case).
     Settle(r)     the delete returned: the record leaves the state
                   (remainingResources, persistStateAfterDelete).
     Kill          kill -9: nothing more is written.
     ForceQuit     write B: the registered force-quit flush saves the records
                   left with the deletes in flight as the suspects
                   (unsettled-marker.ts#destroyMarkerNow via stack-lock-guard.ts's
                   exitAfterForceQuitFlush); it may not land (bounded wait), so
                   either the narrowed marker or the earlier one survives.
     Finish        every dispatched delete settled: the last save clears the marker.
     Deploy        the next deploy (destroy-unsettled.ts#reconcileDestroyUnsettled):
                   a suspect record whose resource AWS reports gone is dropped,
                   so the diff creates it; then every declared resource with no
                   record is created. A suspect AWS still reports stays suspect
                   for a later deploy inside a settle window: with a sent delete
                   gone at once (below) that only re-reads a live resource, so
                   the model clears the marker.

   Assumptions: the template declares every resource; an existence read is
   conclusive (an unreadable one refuses the deploy, which changes nothing);
   a resource a delete was sent for is gone at once, never "still deleting".

   Mode = "none" is main before #9194 (no marker); "flushOnly" writes B but
   not A, which a kill defeats. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, Mode

Res == 1..N

VARIABLES aws, rec, inFlight, marked, suspect, phase
vars == <<aws, rec, inFlight, marked, suspect, phase>>

Init ==
  /\ aws = [r \in Res |-> "live"]
  /\ rec = [r \in Res |-> TRUE]
  /\ inFlight = {}
  /\ marked = FALSE
  /\ suspect = {}
  /\ phase = "start"

MarkAll ==
  /\ phase = "start"
  /\ phase' = "destroying"
  /\ IF Mode = "fixed"
       THEN /\ marked' = TRUE /\ suspect' = Res
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight>>

Send(r) ==
  /\ phase = "destroying"
  /\ rec[r] /\ r \notin inFlight /\ aws[r] = "live"
  /\ inFlight' = inFlight \cup {r}
  /\ aws' = [aws EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<rec, marked, suspect, phase>>

Settle(r) ==
  /\ phase = "destroying"
  /\ r \in inFlight
  /\ inFlight' = inFlight \ {r}
  /\ rec' = [rec EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<aws, marked, suspect, phase>>

Kill ==
  /\ phase \in {"start", "destroying"}
  /\ phase' = "stopped"
  /\ UNCHANGED <<aws, rec, inFlight, marked, suspect>>

ForceQuit ==
  /\ phase = "destroying"
  /\ phase' = "stopped"
  /\ IF Mode # "none"
       THEN \/ /\ marked' = (inFlight # {})
               /\ suspect' = inFlight
            \/ UNCHANGED <<marked, suspect>>
       ELSE UNCHANGED <<marked, suspect>>
  /\ UNCHANGED <<aws, rec, inFlight>>

Finish ==
  /\ phase = "destroying"
  /\ inFlight = {}
  /\ phase' = "stopped"
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ UNCHANGED <<aws, rec, inFlight>>

Deploy ==
  /\ phase = "stopped"
  /\ LET dropped == IF marked THEN {r \in suspect : rec[r] /\ aws[r] = "gone"} ELSE {}
         kept == {r \in Res : rec[r] /\ r \notin dropped}
     IN /\ aws' = [r \in Res |-> IF r \in kept THEN aws[r] ELSE "live"]
        /\ rec' = [r \in Res |-> TRUE]
  /\ inFlight' = {}
  /\ marked' = FALSE
  /\ suspect' = {}
  /\ phase' = "deployed"

Done ==
  /\ phase = "deployed"
  /\ UNCHANGED vars

Next ==
  \/ MarkAll \/ Kill \/ ForceQuit \/ Finish \/ Deploy \/ Done
  \/ \E r \in Res : Send(r) \/ Settle(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in [Res -> {"live", "gone"}]
  /\ rec \in [Res -> BOOLEAN]
  /\ inFlight \subseteq Res
  /\ marked \in BOOLEAN
  /\ suspect \subseteq Res
  /\ phase \in {"start", "destroying", "stopped", "deployed"}

\* A record whose resource is gone is always a suspect while the destroy is
\* stopped: the deploy can find it.
GoneRecordSuspect ==
  phase = "stopped" => \A r \in Res : (rec[r] /\ aws[r] = "gone") => (marked /\ r \in suspect)

\* After the deploy every resource its state records exists in AWS.
DeployConverges ==
  phase = "deployed" => \A r \in Res : rec[r] => aws[r] = "live"
===========================================================================
