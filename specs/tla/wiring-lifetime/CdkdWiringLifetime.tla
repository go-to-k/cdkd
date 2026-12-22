------------------------- MODULE CdkdWiringLifetime -------------------------
(* The AWS wiring's temp dirs of a `cdkd local run-task` that outlives the
   cdkd process (go-to-k/cdkd#8401): `--detach`, or a `--keep-running` task
   retained for debugging.  cdk-local's wiring writes a CA bundle, a Java
   trust store or a sidecar config into a temp dir it owns (on its dispose
   list, `owner.pid` naming this process).  The task's app containers
   bind-mount it, and so do its forwarders and metadata sidecar (the CA
   bundle, `resign.json`).  The wiring's `process.once('exit')` hook disposes
   every dir still on the list.  One dir, one app container and one
   forwarder (standing for every forwarder and the sidecar) stand for all of
   them: each is handled alike.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/local/ecs-task-runner/detached-wiring.ts
     src/local/ecs-task-runner/detached-record.ts
     src/local/detached-tasks.ts
     src/cli/commands/local-run-task/command.ts

   Code map:
     Retain       the run keeps its containers.  `--detach`:
                  command.ts#runTask, then the health wait (command.ts#runTask);
                  `--keep-running`: the `retainTask` callback,
                  command.ts#retainTask, no wait.  With Fix, a Docker client
                  (`identity` set) calls `recordTaskKeepingWiring`
                  (detached-wiring.ts#recordTaskKeepingWiring): `keepWiringTempDirs()` hands the
                  dirs over (cdk-local's `keepTempFiles`: writes the `kept`
                  marker, drops `owner.pid`, takes them off the dispose
                  list), a dir whose marker could not be written
                  (`markerFails`) is warned about and left out of the record
                  (detached-wiring.ts#recordTaskKeepingWiring), and `recordTask` lists the rest
                  (detached-record.ts#recordTask).  A record that cannot be written
                  (`recordFails`) releases the recorded dirs at once
                  (detached-wiring.ts#recordTaskKeepingWiring) and the run removes its containers
                  (`doomed`).  A client with no engine id (`identity` unset)
                  keeps the dirs and names them: under `--detach` at
                  command.ts#runTask, BEFORE the wait when
                  `NoticeBeforeWait` (else after it, the pre-review order);
                  under `--keep-running` at command.ts#retainTask when
                  `NoEngineKeep` (else the fix's first version: nothing
                  kept).  Without Fix, nothing is handed over.
     WaitEnd      the `--detach` health wait ends; a notice still pending is
                  printed.
     Interrupt    a ^C during the wait: the process exits at once (the exit
                  hook runs), no later notice.
     TearDown     a doomed run's containers are removed (cleanupEcsRun).
     End          a run that is not retained removes its containers first.
     Exit         the process exits: the exit hook disposes every dir still
                  on the list (cdk-local `setActiveWorkloadAwsWiring`).
     Kill         the process dies with no exit hook (kill -9), its pid now
                  dead: an owned dir keeps `owner.pid`.
     Sweep        cdk-local's `sweepStaleResignDirs` at a later run: removes
                  a dir with a dead owner pid and no `kept` marker.
     Stop/Restart a retained app container stops, or restarts.
     StopTask     `cdkd local stop-task`, `removeTaskResources`
                  (detached-tasks.ts#removeTaskResources): the app containers first, each of
                  which may fail; only if all are gone (detached-tasks.ts#removeTaskResources;
                  `Order`, else the dirs go anyway) the forwarders and the
                  sidecar (detached-tasks.ts#removeTaskResources), each of which may
                  fail; and only if those are gone too (detached-tasks.ts#removeTaskResources;
                  `FwdFirst`, else the pre-review order: the dirs before the
                  forwarders) `removeWiringDirs` (detached-record.ts#removeWiringDirs)
                  removes the recorded dirs.  Any failure keeps the record
                  for a retry.

   Assumptions:
     - Each of Retain and StopTask is one step: what lies between its parts
       is synchronous code, or a removal whose failure the step's outcome
       already covers; the state it ends in is the one the invariants see.
     - Exit and Kill come after the run decided (retained, ended or doomed):
       a run killed before that leaves unrecorded containers whatever the
       wiring does, outside this model.
     - A dir whose `kept` marker could not be written still loses its
       `owner.pid` (`keepTempFiles` runs both steps), so the sweep skips it.
     - A recorded dir already gone counts as removed (detached-record.ts#removeWiringDirs),
       a value-level rule left to the unit tests. *)
CONSTANTS Fix, Order, NoEngineKeep, FwdFirst, NoticeBeforeWait

VARIABLES dir, app, fwd, proc, phase, recorded, printed, pending, mode,
          engine, recordFails, markerFails

vars == <<dir, app, fwd, proc, phase, recorded, printed, pending, mode,
          engine, recordFails, markerFails>>

Init ==
  /\ dir = "owned"            \* on the wiring's dispose list, owner.pid set
  /\ app = "live" /\ fwd = "live"
  /\ proc = "running"
  /\ phase = "run"
  /\ recorded = FALSE /\ printed = FALSE /\ pending = FALSE
  /\ mode \in {"detach", "keepRunning"}
  /\ engine \in BOOLEAN        \* a Docker client with an engine id (`identity`)
  /\ recordFails \in BOOLEAN
  /\ markerFails \in BOOLEAN

\* Whether this run hands its dirs over (keepWiringTempDirs).
HandsOver == Fix /\ (engine \/ mode = "detach" \/ NoEngineKeep)
\* What a hand-over leaves.
Kept == IF markerFails THEN "unmarked" ELSE "kept"
\* The phase a retained run goes to: `--detach` waits for health.
After == IF mode = "detach" THEN "waiting" ELSE "retained"
\* The no-engine notice is printed with the keep (else after the wait).
NoticeNow == mode = "keepRunning" \/ NoticeBeforeWait

Retain ==
  /\ phase = "run"
  /\ IF engine /\ recordFails
       THEN \* the record write fails: recorded dirs released, containers removed
            /\ dir' = IF HandsOver THEN (IF markerFails THEN "unmarked" ELSE "gone") ELSE dir
            /\ printed' = (HandsOver /\ markerFails)
            /\ app' = "doomed" /\ fwd' = "doomed" /\ phase' = "doomed"
            /\ UNCHANGED <<recorded, pending>>
       ELSE /\ dir' = IF HandsOver THEN Kept ELSE dir
            /\ recorded' = (engine /\ HandsOver /\ ~markerFails)
            /\ printed' = (HandsOver /\ IF engine THEN markerFails ELSE NoticeNow)
            /\ pending' = (HandsOver /\ ~engine /\ ~NoticeNow)
            /\ phase' = After
            /\ UNCHANGED <<app, fwd>>
  /\ UNCHANGED <<proc, mode, engine, recordFails, markerFails>>

WaitEnd ==
  /\ phase = "waiting" /\ proc = "running"
  /\ phase' = "retained"
  /\ printed' = (printed \/ pending) /\ pending' = FALSE
  /\ UNCHANGED <<dir, app, fwd, proc, recorded, mode, engine, recordFails, markerFails>>

Interrupt ==
  /\ phase = "waiting" /\ proc = "running"
  /\ phase' = "retained" /\ proc' = "exited" /\ pending' = FALSE
  /\ dir' = IF dir = "owned" THEN "gone" ELSE dir
  /\ UNCHANGED <<app, fwd, recorded, printed, mode, engine, recordFails, markerFails>>

TearDown ==
  /\ app = "doomed"
  /\ app' = "removed" /\ fwd' = "removed"
  /\ UNCHANGED <<dir, proc, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

End ==
  /\ phase = "run"
  /\ app' = "removed" /\ fwd' = "removed" /\ phase' = "ended"
  /\ UNCHANGED <<dir, proc, recorded, printed, pending, mode, engine, recordFails,
                 markerFails>>

Exit ==
  /\ proc = "running" /\ phase \in {"retained", "doomed", "ended"}
  /\ proc' = "exited"
  /\ dir' = IF dir = "owned" THEN "gone" ELSE dir
  /\ UNCHANGED <<app, fwd, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

Kill ==
  /\ proc = "running" /\ phase \in {"retained", "doomed", "ended"}
  /\ proc' = "killed"
  /\ UNCHANGED <<dir, app, fwd, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

\* Only an owned dir carries owner.pid and lacks the `kept` marker.
Sweep ==
  /\ proc # "running" /\ dir = "owned"
  /\ dir' = "gone"
  /\ UNCHANGED <<app, fwd, proc, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

Stop ==
  /\ phase = "retained" /\ app = "live"
  /\ app' = "stopped"
  /\ UNCHANGED <<dir, fwd, proc, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

Restart ==
  /\ phase = "retained" /\ app = "stopped"
  /\ app' = "live"
  /\ UNCHANGED <<dir, fwd, proc, phase, recorded, printed, pending, mode, engine,
                 recordFails, markerFails>>

\* One `stop-task`: `appOk` / `fwdOk` say whether each removal succeeded.
StopTask(appOk, fwdOk) ==
  /\ phase = "retained" /\ engine /\ (app \in {"live", "stopped"} \/ fwd = "live")
  /\ LET appGone == appOk \/ app = "removed"
         fwdGone == appGone /\ (fwdOk \/ fwd = "removed")
         dirsGo  == recorded /\ IF ~appGone THEN ~Order
                                ELSE IF FwdFirst THEN fwdGone ELSE TRUE
     IN /\ app' = IF appGone THEN "removed" ELSE app
        /\ fwd' = IF fwdGone THEN "removed" ELSE fwd
        /\ dir' = IF dirsGo THEN "gone" ELSE dir
        /\ IF appGone /\ fwdGone
             THEN recorded' = FALSE /\ phase' = "stopped"
             ELSE UNCHANGED <<recorded, phase>>
  /\ UNCHANGED <<proc, printed, pending, mode, engine, recordFails, markerFails>>

Next == Retain \/ WaitEnd \/ Interrupt \/ TearDown \/ End \/ Exit \/ Kill
        \/ Sweep \/ Stop \/ Restart
        \/ \E a, f \in BOOLEAN : StopTask(a, f)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ dir \in {"owned", "kept", "unmarked", "gone"}
  /\ app \in {"live", "stopped", "doomed", "removed"}
  /\ fwd \in {"live", "doomed", "removed"}
  /\ proc \in {"running", "exited", "killed"}
  /\ phase \in {"run", "waiting", "retained", "doomed", "ended", "stopped"}
  /\ recorded \in BOOLEAN /\ printed \in BOOLEAN /\ pending \in BOOLEAN
  /\ mode \in {"detach", "keepRunning"} /\ engine \in BOOLEAN
  /\ recordFails \in BOOLEAN /\ markerFails \in BOOLEAN

\* A container that mounts the dir (an app container live or stopped and
\* restartable, a forwarder, the sidecar) still finds the files.
MountedImpliesExists ==
  (app \in {"live", "stopped"} \/ fwd = "live") => dir # "gone"

\* Once the run is over, a dir taken off the dispose list has an owner: the
\* task record `stop-task` removes it with, or a notice that named it.
NamedBeforeEnd ==
  (proc # "running" /\ dir \in {"kept", "unmarked"}) => (recorded \/ printed)

\* `stop-task` leaves nothing of the wiring behind but a dir it named.
StopReleases ==
  phase = "stopped" => (dir = "gone" \/ (dir = "unmarked" /\ printed))
=============================================================================
