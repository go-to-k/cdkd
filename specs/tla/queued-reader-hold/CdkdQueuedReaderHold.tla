-------------------------- MODULE CdkdQueuedReaderHold --------------------------
(* `cdkd rollback` of a replacement X whose new copy, and of a created C, that
   R's copy may read: R's revert answered a new physical id, so the copy it
   moved off is listed in `supersededResources` and queued for the moved-id
   cleanup.  C may read X's new copy; so may B, another copy (a re-adopt's
   kept new copy, a moved-off copy whose delete failed).  #9641: the cleanup
   ran only after the whole replay, so X's and C's steps kept them for R's
   copy, which the cleanup then deleted: an unused copy in state and exit 2.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/ready-moved-id-cleanups.ts
     src/deployment/rollback-executor/listed-copy-readers.ts
     src/deployment/rollback-executor/delete-gate.ts

   Each copy has TRUTH (`*Live`: it exists in AWS) apart from VISIBILITY
   (`*Tracked`: in state, listed, or held by the replay's queue).  Decisions
   read only what is tracked; NoDeleteUnderReader is judged on what is live.

     Mode = "D"        the fix: R's queued delete runs as soon as nothing left
                       to replay can read the id (ready-moved-id-cleanups.ts
                       `runReadyMovedIdCleanups`, called before each step in
                       replay-completed.ts), so C's and X's steps come after it.
                       A record holding the id leaves it to the end (`Drain`).
     Mode = "Main"     main before #9641: the cleanup runs after every step.
     Mode = "Release"  main, plus the earlier attempt at #9641: after the
                       cleanup, a kept copy no tracked reader reads is deleted.

     Untracked = "after"  a copy reading X stops being tracked only after X's
                       step decided (the environment: an unverifiable keep, a
                       failed delete no entry could list, a segment boundary).
     Untracked = "any"    also before X's step, and R's copy too.

     Registry = TRUE   every check also reads the run's registry of copies left
                       live (delete-gate.ts `registryHolders`, #9651), so a copy
                       live and out of state is still seen; FALSE: before it.

     TakeR       another record answers R's moved-off id: it owns that id, so
                 R's copy no longer reads anything (listed-copy-readers.ts
                 `listedCopyReaders` skips a held row; the cleanup settles it
                 unsent).
     Interrupt   Ctrl-C: the loop stops before its next step and the end
                 cleanup sends nothing.
     Kill        a force quit anywhere in the run.
     NextDeploy / DeployDelete  the next deploy deletes the listed copies and
                 the kept C, dependents first.

   Witnesses: `Q-prefix` (Mode = "Main") violates NoUnusedKept (#9641);
   `Q-release-prefix` (Mode = "Release") violates NoDeleteUnderReader: B is
   kept tracked at X's step, then left live untracked, and the release
   deletes X under it; `A-prefix` (Mode = "D", Untracked = "any", no
   registry) violates NoDeleteUnderReader, #9651's class; `Q-registry` (the
   same with the registry) holds it. *)
EXTENDS Naturals

CONSTANTS Mode, Untracked, Registry

VARIABLES phase, rReadsX, rReadsC, cReadsX, bReadsX, rLive, rTracked, rQueued, rTaken,
  cLive, cFate, xLive, xFate, bLive, bTracked, interrupted

vars == <<phase, rReadsX, rReadsC, cReadsX, bReadsX, rLive, rTracked, rQueued, rTaken,
  cLive, cFate, xLive, xFate, bLive, bTracked, interrupted>>

reads == <<rReadsX, rReadsC, cReadsX, bReadsX>>
rVars == <<rLive, rTracked, rQueued, rTaken>>
cVars == <<cLive, cFate>>
xVars == <<xLive, xFate>>
bVars == <<bLive, bTracked>>

Running == {"stepB", "revertR", "drain", "stepC", "stepX", "endCleanup", "release"}
Steps == {"drain", "stepC", "stepX"}

Init ==
  /\ phase = "stepB"
  /\ rReadsX \in BOOLEAN /\ rReadsC \in BOOLEAN /\ cReadsX \in BOOLEAN /\ bReadsX \in BOOLEAN
  /\ rLive = TRUE /\ rTracked = TRUE /\ rQueued = FALSE /\ rTaken = FALSE
  /\ cLive = TRUE /\ cFate = "open"
  /\ xLive = TRUE /\ xFate = "open"
  /\ bLive = TRUE /\ bTracked = TRUE
  /\ interrupted = FALSE

\* R's copy, as the steps' reader check sees it, and as AWS holds it.
RSeen(readsIt) == readsIt /\ rLive /\ (rTracked \/ Registry) /\ ~rTaken
RReads(readsIt) == readsIt /\ rLive /\ ~rTaken

\* B's own step: deleted, or kept in state (tracked).
StepB ==
  /\ phase = "stepB"
  /\ bLive' \in BOOLEAN
  /\ phase' = "revertR"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, bTracked, interrupted>>

RevertR ==
  /\ phase = "revertR" /\ ~interrupted
  /\ rQueued' = TRUE
  /\ phase' = IF Mode = "D" THEN "drain" ELSE "stepC"
  /\ UNCHANGED <<reads, rLive, rTracked, rTaken, cVars, xVars, bVars, interrupted>>

\* ready-moved-id-cleanups.ts `sendableNow`: a record holding the id leaves it to the end.
Drain ==
  /\ phase = "drain" /\ ~interrupted
  /\ IF rQueued /\ ~rTaken
       THEN \/ rLive' = FALSE /\ rTracked' = FALSE /\ rQueued' = FALSE
            \/ rQueued' = FALSE /\ UNCHANGED <<rLive, rTracked>>
       ELSE UNCHANGED <<rLive, rTracked, rQueued>>
  /\ phase' = "stepC"
  /\ UNCHANGED <<reads, rTaken, cVars, xVars, bVars, interrupted>>

StepC ==
  /\ phase = "stepC" /\ ~interrupted
  /\ IF RSeen(rReadsC)
       THEN cFate' = "kept" /\ UNCHANGED cLive
       ELSE cFate' = "deleted" /\ cLive' = FALSE
  /\ phase' = "stepX"
  /\ UNCHANGED <<reads, rVars, xVars, bVars, interrupted>>

BSeen == bReadsX /\ bLive /\ (bTracked \/ Registry)
XSeen == RSeen(rReadsX) \/ (cReadsX /\ cLive) \/ BSeen

StepX ==
  /\ phase = "stepX" /\ ~interrupted
  /\ IF XSeen
       THEN xFate' = "kept" /\ UNCHANGED xLive
       ELSE xFate' = "deleted" /\ xLive' = FALSE
  /\ phase' = "endCleanup"
  /\ UNCHANGED <<reads, rVars, cVars, bVars, interrupted>>

\* The loop reads the interrupt before each step and breaks to the end.
Stop ==
  /\ phase \in Steps \cup {"revertR"} /\ interrupted
  /\ phase' = "endCleanup"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, bVars, interrupted>>

EndCleanup ==
  /\ phase = "endCleanup"
  /\ IF rQueued /\ ~interrupted
       THEN IF rTaken
              THEN rQueued' = FALSE /\ rTracked' = FALSE /\ UNCHANGED rLive
              ELSE \/ rLive' = FALSE /\ rTracked' = FALSE /\ rQueued' = FALSE
                   \/ rQueued' = FALSE /\ UNCHANGED <<rLive, rTracked>>
       ELSE UNCHANGED <<rLive, rTracked, rQueued>>
  /\ phase' = IF Mode = "Release" /\ ~interrupted THEN "release" ELSE "done"
  /\ UNCHANGED <<reads, rTaken, cVars, xVars, bVars, interrupted>>

\* The earlier attempt: a kept copy is deleted once no tracked reader reads it.
Release ==
  /\ phase = "release"
  /\ LET cGo == cFate = "kept" /\ ~RSeen(rReadsC)
         cLiveNext == IF cGo THEN FALSE ELSE cLive
         xGo == xFate = "kept" /\ ~(RSeen(rReadsX) \/ (cReadsX /\ cLiveNext) \/ BSeen)
     IN /\ cLive' = cLiveNext
        /\ cFate' = IF cGo THEN "released" ELSE cFate
        /\ xLive' = IF xGo THEN FALSE ELSE xLive
        /\ xFate' = IF xGo THEN "released" ELSE xFate
  /\ phase' = "done"
  /\ UNCHANGED <<reads, rVars, bVars, interrupted>>

TakeR ==
  /\ phase \in {"revertR", "drain", "stepC", "stepX"} /\ rLive /\ ~rTaken
  /\ rTaken' = TRUE
  /\ UNCHANGED <<phase, reads, rLive, rTracked, rQueued, cVars, xVars, bVars, interrupted>>

LeaveBUntracked ==
  /\ phase \in Running /\ bLive /\ bTracked
  /\ Untracked = "any" \/ xFate # "open"
  /\ bTracked' = FALSE
  /\ UNCHANGED <<phase, reads, rVars, cVars, xVars, bLive, interrupted>>

LeaveRUntracked ==
  /\ Untracked = "any" /\ phase \in Running /\ rLive /\ rTracked /\ rQueued
  /\ rTracked' = FALSE
  /\ UNCHANGED <<phase, reads, rLive, rQueued, rTaken, cVars, xVars, bVars, interrupted>>

Interrupt ==
  /\ phase \in Running /\ ~interrupted
  /\ interrupted' = TRUE
  /\ UNCHANGED <<phase, reads, rVars, cVars, xVars, bVars>>

Kill ==
  /\ phase \in Running
  /\ phase' = "killed"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, bVars, interrupted>>

NextDeploy ==
  /\ phase \in {"done", "killed"}
  /\ phase' = "deploy"
  /\ UNCHANGED <<reads, rVars, cVars, xVars, bVars, interrupted>>

\* Dependents first: R's listed copy, then the kept C, then X's kept new copy.
DeployDelete ==
  /\ phase = "deploy"
  /\ CASE rLive /\ rTracked /\ ~rTaken ->
            rLive' = FALSE /\ rTracked' = FALSE /\ rQueued' = FALSE
            /\ UNCHANGED <<cVars, xVars, phase>>
       [] ~(rLive /\ rTracked /\ ~rTaken) /\ cLive /\ cFate = "kept" ->
            cLive' = FALSE /\ cFate' = "deployed" /\ UNCHANGED <<rLive, rTracked, rQueued, xVars, phase>>
       [] ~(rLive /\ rTracked /\ ~rTaken) /\ ~(cLive /\ cFate = "kept") /\ xLive /\ xFate = "kept" ->
            xLive' = FALSE /\ xFate' = "deployed" /\ UNCHANGED <<rLive, rTracked, rQueued, cVars, phase>>
       [] OTHER ->
            phase' = "converged" /\ UNCHANGED <<rLive, rTracked, rQueued, cVars, xVars>>
  /\ UNCHANGED <<reads, rTaken, bVars, interrupted>>

Converged == phase = "converged" /\ UNCHANGED vars

Next ==
  StepB \/ RevertR \/ Drain \/ StepC \/ StepX \/ Stop \/ EndCleanup \/ Release
  \/ TakeR \/ LeaveBUntracked \/ LeaveRUntracked \/ Interrupt \/ Kill
  \/ NextDeploy \/ DeployDelete \/ Converged
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(StepB) /\ WF_vars(RevertR) /\ WF_vars(Drain) /\ WF_vars(StepC) /\ WF_vars(StepX)
  /\ WF_vars(Stop) /\ WF_vars(EndCleanup) /\ WF_vars(Release)
  /\ WF_vars(NextDeploy) /\ WF_vars(DeployDelete)

TypeOK ==
  /\ phase \in Running \cup {"done", "killed", "deploy", "converged"}
  /\ rReadsX \in BOOLEAN /\ rReadsC \in BOOLEAN /\ cReadsX \in BOOLEAN /\ bReadsX \in BOOLEAN
  /\ rLive \in BOOLEAN /\ rTracked \in BOOLEAN /\ rQueued \in BOOLEAN /\ rTaken \in BOOLEAN
  /\ cLive \in BOOLEAN /\ cFate \in {"open", "kept", "deleted", "released", "deployed"}
  /\ xLive \in BOOLEAN /\ xFate \in {"open", "kept", "deleted", "released", "deployed"}
  /\ bLive \in BOOLEAN /\ bTracked \in BOOLEAN /\ interrupted \in BOOLEAN

\* NoDeleteUnderReader: the rollback deletes no copy while a live copy, tracked or not, reads it.
NoDeleteUnderReader ==
  phase \notin {"deploy", "converged"} =>
    /\ ~xLive => ~RReads(rReadsX) /\ ~(cReadsX /\ cLive) /\ ~(bReadsX /\ bLive)
    /\ ~cLive => ~RReads(rReadsC)
\* NoUnusedKept (#9641): a run that ends uninterrupted keeps no copy nothing live reads.
NoUnusedKept ==
  phase = "done" /\ ~interrupted /\ ~rTaken =>
    /\ cFate = "kept" => RReads(rReadsC)
    /\ xFate = "kept" => RReads(rReadsX) \/ (cReadsX /\ cLive) \/ (bReadsX /\ bLive)
\* QueuedListed: a copy of R the replay still owns is listed, so a kill loses none.
QueuedListed == (Untracked = "after" /\ rQueued) => rTracked
Converges == <>(phase = "converged")
=============================================================================
