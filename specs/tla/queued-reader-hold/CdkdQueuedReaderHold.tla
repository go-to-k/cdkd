-------------------------- MODULE CdkdQueuedReaderHold --------------------------
(* `cdkd rollback` of a replacement X whose new copy, and of a created C,
   are kept at their steps for readers the moved-id cleanup deletes at the
   end of the replay: R's copy the replay moved off (R's revert answered a
   new physical id, so the copy it left is listed in `supersededResources`
   and queued for the cleanup).  R's copy may read X's new copy, C, or both;
   C may read X's new copy.  #9641: the keep was decided before the cleanup
   ran and never revisited, so once the cleanup deleted R's copy the rollback
   ended with an unused copy in state and exit 2.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-kept-release.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/superseded-resources.ts
     src/deployment/deploy-engine/superseded-retry.ts

   The steps decide as main always did (StepC, StepX): a held copy is kept
   (`keep` in finish.ts / replay-completed.ts, a re-adopt's keep in
   replay-revert.ts, the created-delete keep in replay-orphan-delete.ts
   `replayDelete`), each keep registering a release (`NewCopyReaders.onKept`).
   X stands for any of the three reversal arms' new copy.  The fix (Release) runs after
   `runMovedIdCleanups` (replay-kept-release.ts `releaseKeptCopies`): it
   releases a kept copy, in fixpoint order, only when a fresh run of main's
   check passes at that moment.  Its parts, each a flag:

     ConfirmedDelete  every listed copy that read it at its keep was deleted by
                      the cleanup (or by an earlier release), confirmed by the
                      provider for that copy's own logical id (a physical id is
                      unique per provider only), not merely gone from the
                      listing: a record
                      that took R's id makes the cleanup settle R's entry
                      without a delete (replay-moved-id-cleanup.ts
                      `queue.deleted`).
     FreshCheck       main's full reader check, run again now, plus the
                      resources the replay left live and the moved-off copies
                      the cleanup did not delete that read it: a kept C
                      that reads X's new copy still holds it (`keptCreatesOf`).
     RecheckHolder    a record of the stack, of any type, that took the copy's
                      physical id keeps it (replay-kept-release.ts
                      `heldElsewhere`, then superseded-resources.ts
                      `supersededHolderOf` in finish.ts and replay-revert.ts):
                      the copy stays kept and listed, and the next deploy
                      drops its entry unsent.
     RecheckInterrupt the interrupt is read before each release, not once at
                      the cleanup's start; a release it stops reports it.

     StepC / StepX  main's decisions: C (dependents first) kept iff R's copy
                    reads it, X's new copy kept iff R's copy or a live C reads
                    it.  Eager deletes at the step instead (a design witness).
     RepointC       the replay re-points a kept C (its record moves off its
                    created id): its release is refused, and X stays held by
                    it, as on main.
     TakeR / TakeX / TakeC  another resource's update answers that physical
                    id: a record now holds it.
     Interrupt      Ctrl-C during the cleanup or the release.
     Kill           a force quit anywhere in the run.
     Cleanup        R's copy is deleted, its delete fails, or (taken) its entry
                    is settled unsent; nothing is sent once interrupted at the
                    cleanup's start.
     ReleaseC / ReleaseX  one release; ReleaseEnd when none is ready.
     NextDeploy / DeployDelete  the next deploy deletes the listed copies and
                    the kept C, dependents first; one a record holds is dropped
                    unsent (superseded-retry.ts `carriedSupersededRetrier`).

   Witnesses: Release = FALSE (`Q-prefix`), main before #9641: an unused copy
   is kept; Eager = TRUE (`Q-eager-prefix`): deleting at the step removes a
   copy R's copy still reads; FreshCheck = FALSE (`R1-prefix`): X's new copy
   is released while the kept C reads it; RecheckHolder = FALSE
   (`R2-prefix`): a release deletes a physical id a record took;
   ConfirmedDelete = FALSE (`R3-prefix`): a record takes R's id, the cleanup
   settles R's entry unsent, and X's new copy is deleted under R's live copy;
   RecheckInterrupt = FALSE (`I-prefix`): an interrupt during the cleanup
   does not stop the release. *)
EXTENDS Naturals

CONSTANTS Release, Eager, FreshCheck, RecheckHolder, ConfirmedDelete, RecheckInterrupt

VARIABLES phase, rReadsX, rReadsC, cReadsX, rLive, rListed, rGone, rTaken,
  cLive, cFate, cMoved, cTaken, xLive, xListed, xFate, xTaken,
  interrupted, cleanupSawInterrupt, actedAfterInterrupt, stoppedForInterrupt, reported

vars == <<phase, rReadsX, rReadsC, cReadsX, rLive, rListed, rGone, rTaken,
  cLive, cFate, cMoved, cTaken, xLive, xListed, xFate, xTaken,
  interrupted, cleanupSawInterrupt, actedAfterInterrupt, stoppedForInterrupt, reported>>

rVars == <<rLive, rListed, rGone, rTaken>>
cVars == <<cLive, cFate, cMoved, cTaken>>
xVars == <<xLive, xListed, xFate, xTaken>>
iVars == <<interrupted, cleanupSawInterrupt, actedAfterInterrupt, stoppedForInterrupt, reported>>
reads == <<rReadsX, rReadsC, cReadsX>>

Init ==
  /\ phase = "stepC"
  /\ rReadsX \in BOOLEAN /\ rReadsC \in BOOLEAN /\ cReadsX \in BOOLEAN
  /\ rLive = TRUE /\ rListed = TRUE /\ rGone = FALSE /\ rTaken = FALSE
  /\ cLive = TRUE /\ cFate = "open" /\ cMoved = FALSE /\ cTaken = FALSE
  /\ xLive = TRUE /\ xListed = TRUE /\ xFate = "open" /\ xTaken = FALSE
  /\ interrupted = FALSE /\ cleanupSawInterrupt = FALSE /\ actedAfterInterrupt = FALSE
  /\ stoppedForInterrupt = FALSE /\ reported = FALSE

StepC ==
  /\ phase = "stepC"
  /\ IF rReadsC /\ ~Eager
       THEN cFate' = "kept" /\ UNCHANGED cLive
       ELSE cFate' = "deleted" /\ cLive' = FALSE
  /\ phase' = "repoint"
  /\ UNCHANGED <<reads, rVars, cMoved, cTaken, xVars, iVars>>

RepointC ==
  /\ phase = "repoint"
  /\ \/ cFate = "kept" /\ cMoved' = TRUE
     \/ UNCHANGED cMoved
  /\ phase' = "stepX"
  /\ UNCHANGED <<reads, rVars, cLive, cFate, cTaken, xVars, iVars>>

StepX ==
  /\ phase = "stepX"
  /\ IF (rReadsX \/ (cReadsX /\ cLive)) /\ ~Eager
       THEN xFate' = "kept" /\ UNCHANGED <<xLive, xListed>>
       ELSE xFate' = "deleted" /\ xLive' = FALSE /\ xListed' = FALSE
  /\ phase' = "cleanup"
  /\ UNCHANGED <<reads, rVars, cVars, xTaken, iVars>>

TakeR ==
  /\ phase = "cleanup" /\ rLive /\ ~rTaken
  /\ rTaken' = TRUE
  /\ UNCHANGED <<phase, reads, rLive, rListed, rGone, cVars, xVars, iVars>>

TakeX ==
  /\ phase \in {"cleanup", "release"} /\ xLive /\ ~xTaken
  /\ xTaken' = TRUE
  /\ UNCHANGED <<phase, reads, rVars, cVars, xLive, xListed, xFate, iVars>>

TakeC ==
  /\ phase \in {"cleanup", "release"} /\ cLive /\ cFate = "kept" /\ ~cTaken
  /\ cTaken' = TRUE
  /\ UNCHANGED <<phase, reads, rVars, cLive, cFate, cMoved, xVars, iVars>>

Interrupt ==
  /\ phase \in {"cleanup", "release"} /\ ~interrupted
  /\ interrupted' = TRUE
  /\ UNCHANGED <<phase, reads, rVars, cVars, xVars, cleanupSawInterrupt, actedAfterInterrupt,
       stoppedForInterrupt, reported>>

Kill ==
  /\ phase \in {"stepC", "repoint", "stepX", "cleanup", "release"}
  /\ phase' = "killed"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, iVars>>

Cleanup ==
  /\ phase = "cleanup"
  /\ cleanupSawInterrupt' = interrupted
  /\ \/ interrupted /\ UNCHANGED <<rLive, rListed, rGone>>
     \/ ~interrupted /\ rTaken /\ rListed' = FALSE /\ UNCHANGED <<rLive, rGone>>
     \/ ~interrupted /\ ~rTaken /\ rLive' = FALSE /\ rListed' = FALSE /\ rGone' = TRUE
     \/ ~interrupted /\ ~rTaken /\ UNCHANGED <<rLive, rListed, rGone>>
  /\ phase' = IF Release THEN "release" ELSE "done"
  /\ UNCHANGED <<reads, rTaken, cVars, xVars, interrupted, actedAfterInterrupt,
       stoppedForInterrupt, reported>>

\* What the release reads as "R's copy no longer reads it".
RReleased == IF ConfirmedDelete THEN rGone ELSE ~rListed
\* What the release reads as "interrupted".
SeesInterrupt == IF RecheckInterrupt THEN interrupted ELSE cleanupSawInterrupt

CReady == cFate = "kept" /\ ~cMoved /\ (rReadsC => RReleased) /\ ~(RecheckHolder /\ cTaken)
XReady ==
  /\ xFate = "kept"
  /\ ~(RecheckHolder /\ xTaken)
  /\ rReadsX => RReleased
  /\ FreshCheck => (cReadsX => ~cLive)

StopForInterrupt ==
  /\ phase = "release" /\ (CReady \/ XReady) /\ SeesInterrupt
  /\ stoppedForInterrupt' = TRUE /\ reported' = TRUE /\ phase' = "done"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, interrupted, cleanupSawInterrupt,
       actedAfterInterrupt>>

ReleaseC ==
  /\ phase = "release" /\ CReady /\ ~SeesInterrupt
  /\ cFate' = "released" /\ cLive' = FALSE
  /\ actedAfterInterrupt' = (actedAfterInterrupt \/ interrupted)
  /\ UNCHANGED <<phase, reads, rVars, cMoved, cTaken, xVars, interrupted, cleanupSawInterrupt,
       stoppedForInterrupt, reported>>

ReleaseX ==
  /\ phase = "release" /\ XReady /\ ~SeesInterrupt
  /\ xFate' = "released" /\ xLive' = FALSE /\ xListed' = FALSE
  /\ actedAfterInterrupt' = (actedAfterInterrupt \/ interrupted)
  /\ UNCHANGED <<phase, reads, rVars, cVars, xTaken, interrupted, cleanupSawInterrupt,
       stoppedForInterrupt, reported>>

ReleaseEnd ==
  /\ phase = "release" /\ ~CReady /\ ~XReady
  /\ phase' = "done"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, iVars>>

NextDeploy ==
  /\ phase \in {"done", "killed"}
  /\ phase' = "deploy"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, iVars>>

\* Dependents first: R's copy, then the kept C, then X's listed new copy.
DeployDelete ==
  /\ phase = "deploy"
  /\ CASE rListed ->
            /\ rListed' = FALSE /\ rLive' = (rLive /\ rTaken)
            /\ UNCHANGED <<rGone, cVars, xVars, phase>>
       [] ~rListed /\ cLive /\ cFate \in {"open", "kept"} ->
            /\ cFate' = "deployed" /\ cLive' = cTaken
            /\ UNCHANGED <<rVars, cMoved, cTaken, xVars, phase>>
       [] ~rListed /\ ~(cLive /\ cFate \in {"open", "kept"}) /\ xListed ->
            /\ xListed' = FALSE /\ xLive' = (xLive /\ xTaken)
            /\ UNCHANGED <<rVars, cVars, xFate, xTaken, phase>>
       [] OTHER ->
            phase' = "converged" /\ UNCHANGED <<rVars, cVars, xVars>>
  /\ UNCHANGED <<reads, rTaken, iVars>>

Converged == phase = "converged" /\ UNCHANGED vars

Next ==
  StepC \/ RepointC \/ StepX \/ TakeR \/ TakeX \/ TakeC \/ Interrupt \/ Kill \/ Cleanup
  \/ StopForInterrupt \/ ReleaseC \/ ReleaseX \/ ReleaseEnd \/ NextDeploy \/ DeployDelete
  \/ Converged
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(StepC) /\ WF_vars(RepointC) /\ WF_vars(StepX) /\ WF_vars(Cleanup)
  /\ WF_vars(StopForInterrupt \/ ReleaseC \/ ReleaseX \/ ReleaseEnd)
  /\ WF_vars(NextDeploy) /\ WF_vars(DeployDelete)

TypeOK ==
  /\ phase \in {"stepC", "repoint", "stepX", "cleanup", "release", "done", "killed", "deploy",
       "converged"}
  /\ rReadsX \in BOOLEAN /\ rReadsC \in BOOLEAN /\ cReadsX \in BOOLEAN
  /\ rLive \in BOOLEAN /\ rListed \in BOOLEAN /\ rGone \in BOOLEAN /\ rTaken \in BOOLEAN
  /\ cLive \in BOOLEAN /\ cMoved \in BOOLEAN /\ cTaken \in BOOLEAN
  /\ cFate \in {"open", "kept", "deleted", "released", "deployed"}
  /\ xLive \in BOOLEAN /\ xListed \in BOOLEAN /\ xTaken \in BOOLEAN
  /\ xFate \in {"open", "kept", "deleted", "released"}
  /\ interrupted \in BOOLEAN /\ cleanupSawInterrupt \in BOOLEAN
  /\ actedAfterInterrupt \in BOOLEAN /\ stoppedForInterrupt \in BOOLEAN /\ reported \in BOOLEAN

\* NoDeleteUnderReader: the rollback deletes no copy while a live copy still reads it.
NoDeleteUnderReader ==
  phase \notin {"deploy", "converged"} =>
    /\ ~xLive => ~(rReadsX /\ rLive) /\ ~(cReadsX /\ cLive)
    /\ ~cLive => ~(rReadsC /\ rLive)
\* NoUnusedKept (#9641): a run that ends uninterrupted, with every reader of a kept copy deleted
\* and no record holding it, does not leave it kept. A re-pointed C stays, as on main.
NoUnusedKept ==
  phase = "done" /\ ~interrupted =>
    /\ (~cMoved /\ ~cTaken /\ ~(rReadsC /\ rLive)) => cFate # "kept"
    /\ (~cMoved /\ ~xTaken /\ ~(rReadsX /\ rLive) /\ ~(cReadsX /\ cLive)) => xFate # "kept"
\* NoDeleteHeld: a physical id a record of the stack holds is never deleted.
NoDeleteHeld == (xTaken => xLive) /\ (cTaken => cLive)
\* InterruptHonoured: no release deletes after a Ctrl-C, and one it stops reports it.
InterruptHonoured == ~actedAfterInterrupt /\ (stoppedForInterrupt => reported)
\* Untracked: a live copy is listed, in state, or held by a record, so a kill loses none.
Untracked ==
  /\ rLive => rListed \/ rTaken
  /\ xLive => xListed \/ xTaken
Converges == <>(phase = "converged")
=============================================================================
