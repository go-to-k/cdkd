-------------------------- MODULE CdkdQueuedReaderHold --------------------------
(* `cdkd rollback` of a replacement X whose reversal re-creates the old copy
   and then decides on X's new copy, while the only readers of that new copy
   wait on the moved-id cleanup: R's copy the replay moved off (R's revert
   answered a new physical id, so the copy it left is listed in
   `supersededResources` and queued for the cleanup), and C, a created
   resource whose delete waits on that cleanup because only R's queued copy
   reads it.  #9641: the hold was decided before the cleanup ran, so the
   queued copy kept X's new copy; the cleanup then deleted R's copy and the
   rollback ended with an unused new copy in state.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-scope.ts
     src/deployment/superseded-resources.ts
     src/deployment/deploy-engine/superseded-retry.ts

   The fix (Postpone): when every reader holding the copy reads it only
   through a copy the cleanup still deletes or decides on
   (replay-scope.ts `heldOnlyByQueuedCopies`, replay-moved-id-cleanup.ts
   `awaitsQueuedEnd`), the keep-or-delete decision waits on the queue
   (`afterCleanups`) and runs after `runMovedIdCleanups` sent its deletes,
   one decision at a time in queue order: still read, or the deletes skipped
   for an interrupt, keeps it; else it is deleted.  The sites: the split
   delete-new step and a created resource's delete in replay-completed.ts
   `replayRollbackUnbound`, and the one-step reversal in finish.ts
   `finishReverseReplacement`.  C reads X, so C's step (dependents first)
   queues C's decision ahead of X's.  X's new copy is listed from the
   re-create's first save, so a kill anywhere leaves both copies listed.

   CountAwaiting: C, while its decision waits (replay-completed.ts
   `awaitingCreatesOf`), counts as a holder of X (`keptCreatesOf` feeds
   `settledKept`) and as queued (`settledAwaiting` in
   `heldOnlyByQueuedCopies`), so X waits behind C's decision.  Off, C drops
   out of X's holders and X is deleted at its step under a live C.
   RecheckHolder: a deferred delete, decided after other steps ran, keeps
   the physical id when a record of the stack took it since (finish.ts
   `keptForRecordHolder`, superseded-resources.ts `supersededHolderOf`): the
   listing is settled, the resource left to that record.

     HoldStep   X's decision step: keep now (main before #9641), wait for the
                cleanup (the fix), delete now with no holder, or delete now
                anyway (Eager, a design witness).
     TakeId     between the step and the decision, another resource's update
                answers X's new physical id: a record now holds it.
     Interrupt  Ctrl-C after the step: the cleanup sends nothing.
     Kill       a force quit anywhere in the run.
     Cleanup    R's copy is deleted, or its delete fails and it stays listed.
     DecideC    C's waiting decision: deleted unless interrupted or R's copy
                still reads it.
     DecideX    X's waiting decision, after C's.
     NextDeploy the next deploy, after the run ends or is killed.
     DeployDelete  it deletes the listed copies dependents first (R, C, X);
                a listed copy a record holds is dropped unsent
                (superseded-retry.ts `carriedSupersededRetrier`).

   Witnesses: Postpone = FALSE (`Q-prefix`), main before #9641: the copy is
   kept though nothing reads it; Eager = TRUE (`Q-eager-prefix`): deleting at
   the step removes X's new copy while R's copy still reads it;
   CountAwaiting = FALSE (`R1-prefix`): X is deleted at its step while C,
   waiting, reads it; RecheckHolder = FALSE (`R2-prefix`): the deferred
   decision deletes a physical id a record took. *)
EXTENDS Naturals

CONSTANTS Postpone, Eager, CountAwaiting, RecheckHolder

VARIABLES phase, rReads, rLive, rListed, cReads, cLive, xLive, xListed, taken, fate,
  interrupted

vars == <<phase, rReads, rLive, rListed, cReads, cLive, xLive, xListed, taken, fate,
  interrupted>>

Init ==
  /\ phase = "steps"
  /\ rReads \in BOOLEAN /\ rLive = TRUE /\ rListed = TRUE
  /\ cReads \in BOOLEAN /\ cLive = cReads
  /\ xLive = TRUE /\ xListed = TRUE /\ taken = FALSE
  /\ fate = "open" /\ interrupted = FALSE

\* The holders the step counts; both read X only until the queue ends.
StepHolders == rReads \/ (cReads /\ CountAwaiting)

HoldStep ==
  /\ phase = "steps"
  /\ IF Eager \/ ~StepHolders
       THEN /\ fate' = "deleted" /\ xLive' = FALSE /\ xListed' = FALSE
       ELSE /\ fate' = IF Postpone THEN "waiting" ELSE "kept"
            /\ UNCHANGED <<xLive, xListed>>
  /\ phase' = "cleanup"
  /\ UNCHANGED <<rReads, rLive, rListed, cReads, cLive, taken, interrupted>>

TakeId ==
  /\ phase = "cleanup" /\ xLive /\ ~taken
  /\ taken' = TRUE
  /\ UNCHANGED <<phase, rReads, rLive, rListed, cReads, cLive, xLive, xListed, fate,
       interrupted>>

Interrupt ==
  /\ phase = "cleanup" /\ ~interrupted
  /\ interrupted' = TRUE
  /\ UNCHANGED <<phase, rReads, rLive, rListed, cReads, cLive, xLive, xListed, taken,
       fate>>

Kill ==
  /\ phase \in {"steps", "cleanup", "decide", "decideX"}
  /\ phase' = "killed"
  /\ UNCHANGED <<rReads, rLive, rListed, cReads, cLive, xLive, xListed, taken, fate,
       interrupted>>

Cleanup ==
  /\ phase = "cleanup"
  /\ \/ interrupted /\ UNCHANGED <<rLive, rListed>>
     \/ ~interrupted /\ rLive' = FALSE /\ rListed' = FALSE
     \/ ~interrupted /\ UNCHANGED <<rLive, rListed>>
  /\ phase' = "decide"
  /\ UNCHANGED <<rReads, cReads, cLive, xLive, xListed, taken, fate, interrupted>>

DecideC ==
  /\ phase = "decide"
  /\ IF cLive /\ ~interrupted /\ ~rListed
       THEN cLive' = FALSE
       ELSE UNCHANGED cLive
  /\ phase' = "decideX"
  /\ UNCHANGED <<rReads, rLive, rListed, cReads, xLive, xListed, taken, fate, interrupted>>

\* A reader still live when X's waiting decision runs.
LiveReader == (rReads /\ rListed) \/ (cReads /\ cLive)

DecideX ==
  /\ phase = "decideX"
  /\ IF fate = "waiting"
       THEN IF interrupted \/ LiveReader
              THEN fate' = "kept" /\ UNCHANGED <<xLive, xListed>>
              ELSE IF RecheckHolder /\ taken
                     THEN fate' = "handed" /\ xListed' = FALSE /\ UNCHANGED xLive
                     ELSE fate' = "deleted" /\ xLive' = FALSE /\ xListed' = FALSE
       ELSE UNCHANGED <<fate, xLive, xListed>>
  /\ phase' = "done"
  /\ UNCHANGED <<rReads, rLive, rListed, cReads, cLive, taken, interrupted>>

NextDeploy ==
  /\ phase \in {"done", "killed"}
  /\ phase' = "deploy"
  /\ UNCHANGED <<rReads, rLive, rListed, cReads, cLive, xLive, xListed, taken, fate,
       interrupted>>

DeployDelete ==
  /\ phase = "deploy"
  /\ CASE rListed ->
            rLive' = FALSE /\ rListed' = FALSE /\ UNCHANGED <<cLive, xLive, xListed, phase>>
       [] ~rListed /\ cLive ->
            cLive' = FALSE /\ UNCHANGED <<rLive, rListed, xLive, xListed, phase>>
       [] ~rListed /\ ~cLive /\ xListed ->
            /\ xListed' = FALSE
            /\ xLive' = (xLive /\ taken)
            /\ UNCHANGED <<rLive, rListed, cLive, phase>>
       [] OTHER ->
            phase' = "converged" /\ UNCHANGED <<rLive, rListed, cLive, xLive, xListed>>
  /\ UNCHANGED <<rReads, cReads, taken, fate, interrupted>>

Converged == phase = "converged" /\ UNCHANGED vars

Next ==
  HoldStep \/ TakeId \/ Interrupt \/ Kill \/ Cleanup \/ DecideC \/ DecideX
  \/ NextDeploy \/ DeployDelete \/ Converged
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(HoldStep) /\ WF_vars(Cleanup) /\ WF_vars(DecideC) /\ WF_vars(DecideX)
  /\ WF_vars(NextDeploy) /\ WF_vars(DeployDelete)

TypeOK ==
  /\ phase \in {"steps", "cleanup", "decide", "decideX", "done", "killed", "deploy",
       "converged"}
  /\ rReads \in BOOLEAN /\ rLive \in BOOLEAN /\ rListed \in BOOLEAN
  /\ cReads \in BOOLEAN /\ cLive \in BOOLEAN
  /\ xLive \in BOOLEAN /\ xListed \in BOOLEAN /\ taken \in BOOLEAN
  /\ fate \in {"open", "waiting", "kept", "handed", "deleted"} /\ interrupted \in BOOLEAN

\* NoDeleteUnderReader: X's new copy is never deleted while a live reader (R's copy, or C) reads it.
NoDeleteUnderReader == ~xLive => ~(rReads /\ rLive) /\ ~(cReads /\ cLive)
\* NoUnusedKept (#9641): a run whose readers of X are all gone does not keep X's new copy for them.
NoUnusedKept == phase = "done" /\ ~(rReads /\ rLive) /\ ~(cReads /\ cLive) => fate # "kept"
\* NoDeleteHeld: a physical id a record of the stack holds is never deleted.
NoDeleteHeld == taken => xLive
\* Untracked: a live copy is always listed or held by a record, so a killed run leaves nothing untracked.
Untracked == (rLive => rListed) /\ (xLive => xListed \/ taken)
Converges == <>(phase = "converged")
=============================================================================
