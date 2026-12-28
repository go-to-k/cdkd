-------------------------- MODULE CdkdQueuedReaderHold --------------------------
(* `cdkd rollback` of a replacement X whose reversal re-creates the old copy
   and then decides on X's new copy, while the only reader of that new copy is
   R's copy the replay moved off: R's revert answered a new physical id, so the
   copy it left is listed in `supersededResources` and queued for the moved-id
   cleanup, which deletes it once the segment's replay completes.  #9641: the
   hold was decided before the cleanup ran, so the queued copy kept X's new
   copy; the cleanup then deleted R's copy and the rollback ended with an
   unused new copy in state, reported as a partial failure.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-scope.ts

   The fix (Postpone): when every reader holding the copy reads it only
   through a copy the cleanup still deletes or decides on
   (replay-scope.ts `heldOnlyByQueuedCopies`, replay-moved-id-cleanup.ts
   `awaitsQueuedEnd`), the keep-or-delete decision waits on the queue
   (`afterCleanups`) and runs after `runMovedIdCleanups` sent its deletes:
   still read, or the deletes skipped for an interrupt, keeps it; else it is
   deleted.  The sites: the split delete-new step and a created resource's
   delete in replay-completed.ts `replayRollbackUnbound`, and the one-step
   reversal in finish.ts `finishReverseReplacement`.  X's new copy is listed
   from the re-create's first save, so a kill anywhere leaves both copies
   listed: a re-run reads X's op as done, and the next deploy deletes the
   listed copies dependents first.

     HoldStep   the decision step: keep now (main before #9641), wait for the
                cleanup (the fix), or delete now (Eager, a design witness).
     Interrupt  Ctrl-C after the step: the cleanup sends nothing.
     Kill       a force quit anywhere in the run.
     Cleanup    R's copy is deleted, or its delete fails and it stays listed.
     Decide     the waiting decision, after the cleanup.
     NextDeploy the next deploy, after the run ends or is killed (a re-run
                reads X's op as done and changes neither copy).
     DeployDelete  it deletes the listed copies, R's before X's.

   Witnesses: Postpone = FALSE (`Q-prefix`), main before #9641: the copy is
   kept though nothing reads it; Eager = TRUE (`Q-eager-prefix`): deleting at
   the step removes X's new copy while R's copy still reads it. *)
EXTENDS Naturals

CONSTANTS Postpone, Eager

VARIABLES phase, rLive, rListed, xLive, xListed, fate, interrupted

vars == <<phase, rLive, rListed, xLive, xListed, fate, interrupted>>

Init ==
  /\ phase = "steps"
  /\ rLive = TRUE /\ rListed = TRUE
  /\ xLive = TRUE /\ xListed = TRUE
  /\ fate = "open" /\ interrupted = FALSE

HoldStep ==
  /\ phase = "steps"
  /\ IF Eager
       THEN /\ fate' = "deleted" /\ xLive' = FALSE /\ xListed' = FALSE
       ELSE /\ fate' = IF Postpone THEN "waiting" ELSE "kept"
            /\ UNCHANGED <<xLive, xListed>>
  /\ phase' = "cleanup"
  /\ UNCHANGED <<rLive, rListed, interrupted>>

Interrupt ==
  /\ phase = "cleanup" /\ ~interrupted
  /\ interrupted' = TRUE
  /\ UNCHANGED <<phase, rLive, rListed, xLive, xListed, fate>>

Kill ==
  /\ phase \in {"steps", "cleanup", "decide"}
  /\ phase' = "killed"
  /\ UNCHANGED <<rLive, rListed, xLive, xListed, fate, interrupted>>

Cleanup ==
  /\ phase = "cleanup"
  /\ \/ interrupted /\ UNCHANGED <<rLive, rListed>>
     \/ ~interrupted /\ rLive' = FALSE /\ rListed' = FALSE
     \/ ~interrupted /\ UNCHANGED <<rLive, rListed>>
  /\ phase' = "decide"
  /\ UNCHANGED <<xLive, xListed, fate, interrupted>>

Decide ==
  /\ phase = "decide"
  /\ IF fate = "waiting"
       THEN IF interrupted \/ rListed
              THEN fate' = "kept" /\ UNCHANGED <<xLive, xListed>>
              ELSE fate' = "deleted" /\ xLive' = FALSE /\ xListed' = FALSE
       ELSE UNCHANGED <<fate, xLive, xListed>>
  /\ phase' = "done"
  /\ UNCHANGED <<rLive, rListed, interrupted>>

NextDeploy ==
  /\ phase \in {"done", "killed"}
  /\ phase' = "deploy"
  /\ UNCHANGED <<rLive, rListed, xLive, xListed, fate, interrupted>>

DeployDelete ==
  /\ phase = "deploy"
  /\ IF rListed
       THEN rLive' = FALSE /\ rListed' = FALSE /\ UNCHANGED <<xLive, xListed, phase>>
       ELSE IF xListed
              THEN xLive' = FALSE /\ xListed' = FALSE /\ UNCHANGED <<rLive, rListed, phase>>
              ELSE phase' = "converged" /\ UNCHANGED <<rLive, rListed, xLive, xListed>>
  /\ UNCHANGED <<fate, interrupted>>

Converged == phase = "converged" /\ UNCHANGED vars

Next ==
  HoldStep \/ Interrupt \/ Kill \/ Cleanup \/ Decide \/ NextDeploy \/ DeployDelete \/ Converged
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(HoldStep) /\ WF_vars(Cleanup) /\ WF_vars(Decide) /\ WF_vars(NextDeploy)
  /\ WF_vars(DeployDelete)

TypeOK ==
  /\ phase \in {"steps", "cleanup", "decide", "done", "killed", "deploy", "converged"}
  /\ rLive \in BOOLEAN /\ rListed \in BOOLEAN /\ xLive \in BOOLEAN /\ xListed \in BOOLEAN
  /\ fate \in {"open", "waiting", "kept", "deleted"} /\ interrupted \in BOOLEAN

\* NoDeleteUnderReader: X's new copy is never deleted while R's copy, which reads it, is live.
NoDeleteUnderReader == ~xLive => ~rLive
\* NoUnusedKept (#9641): a run that deleted R's copy does not keep X's new copy for it.
NoUnusedKept == phase = "done" /\ ~rLive => fate # "kept"
\* Untracked: a live copy is always listed, so a killed run leaves nothing untracked.
Untracked == (rLive => rListed) /\ (xLive => xListed)
Converges == <>(phase = "converged")
=============================================================================
