------------------------- MODULE CdkdWiringLifetime -------------------------
(* The AWS wiring's temp dirs of a `cdkd local run-task` that outlives the
   cdkd process (go-to-k/cdkd#8401): `--detach`, or a `--keep-running` task
   retained for debugging.  cdk-local's wiring writes a CA bundle, a Java
   trust store or a sidecar config into a temp dir it owns (on its dispose
   list, `owner.pid` naming this process) and the task's containers
   bind-mount it.  The wiring's `process.once('exit')` hook disposes every
   dir still on the list.  One dir and one container stand for all of them:
   each dir is handled alike.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/local/ecs-task-runner/detached-wiring.ts
     src/local/ecs-task-runner/detached-record.ts
     src/local/detached-tasks.ts
     src/cli/commands/local-run-task/command.ts

   Code map:
     Retain       the run keeps its containers.  `--detach`:
                  command.ts:663-665; `--keep-running`: the `retainTask`
                  callback, command.ts:241-260.  With Fix, a Docker client
                  (`identity` set) calls `recordTaskKeepingWiring`
                  (detached-wiring.ts:21): `keepWiringTempDirs()` hands the
                  dirs over first (cdk-local's `keepTempFiles`: writes the
                  `kept` marker, drops `owner.pid`, takes them off the dispose
                  list), then `recordTask` lists them (detached-record.ts:118).
                  A record that cannot be written (`recordFails`) releases
                  the dirs at once (detached-wiring.ts:28-36) and the run
                  removes its containers (`doomed`).  A client with no
                  engine id (`identity` unset) keeps the dirs and prints
                  them (`--detach`: command.ts:663, :698); `NoEngineKeep`
                  says whether the `--keep-running` arm does so too
                  (command.ts:246, added in review: it first returned with
                  the dirs still on the dispose list).
                  Without Fix, nothing is handed over.
     TearDown     a doomed run's containers are removed (cleanupEcsRun).
     End          a run that is not retained removes its containers first.
     Exit         the process exits: the exit hook disposes every dir still
                  on the list (cdk-local `setActiveWorkloadAwsWiring`).
     Kill         the process dies with no exit hook (kill -9), its pid now
                  dead: the dir keeps `owner.pid`.
     Sweep        cdk-local's `sweepStaleResignDirs` at a later run: removes
                  a dir with a dead owner pid and no `kept` marker.
     Stop/Restart a retained container stops, or restarts (needs its mount).
     StopTask     `cdkd local stop-task`, `removeTaskResources`
                  (detached-tasks.ts:173): every container removal first, any
                  of which may fail (the record is then kept for a retry);
                  only when all succeed (detached-tasks.ts:185) does `removeWiringDirs`
                  (detached-record.ts:218) remove the recorded dirs.  With
                  `Order = FALSE` the dirs go whatever the containers did.

   Assumptions:
     - Retain is one step: `keepWiringTempDirs` and `recordTask` are
       synchronous, so no exit runs between them.
     - Exit and Kill come after the run decided (retained, ended or doomed):
       a run killed before that leaves unrecorded containers whatever the
       wiring does, outside this model. *)
CONSTANTS Fix, Order, NoEngineKeep

VARIABLES dir, container, proc, phase, recorded, printed, mode, engine,
          recordFails

vars == <<dir, container, proc, phase, recorded, printed, mode, engine,
          recordFails>>

Init ==
  /\ dir = "owned"            \* on the wiring's dispose list, owner.pid set
  /\ container = "live"
  /\ proc = "running"
  /\ phase = "run"
  /\ recorded = FALSE /\ printed = FALSE
  /\ mode \in {"detach", "keepRunning"}
  /\ engine \in BOOLEAN        \* a Docker client with an engine id (`identity`)
  /\ recordFails \in BOOLEAN

\* Whether this run hands its dirs over (keepWiringTempDirs).
HandsOver == Fix /\ (engine \/ mode = "detach" \/ NoEngineKeep)

Retain ==
  /\ phase = "run"
  /\ IF engine /\ recordFails
       THEN \* the record write fails: dirs released, containers removed
            /\ dir' = IF HandsOver THEN "gone" ELSE dir
            /\ container' = "doomed" /\ phase' = "doomed"
            /\ UNCHANGED <<recorded, printed>>
       ELSE /\ dir' = IF HandsOver THEN "kept" ELSE dir
            /\ recorded' = (engine /\ HandsOver)
            /\ printed' = (~engine /\ HandsOver)
            /\ phase' = "retained"
            /\ UNCHANGED container
  /\ UNCHANGED <<proc, mode, engine, recordFails>>

TearDown ==
  /\ container = "doomed"
  /\ container' = "removed"
  /\ UNCHANGED <<dir, proc, phase, recorded, printed, mode, engine, recordFails>>

End ==
  /\ phase = "run"
  /\ container' = "removed" /\ phase' = "ended"
  /\ UNCHANGED <<dir, proc, recorded, printed, mode, engine, recordFails>>

Exit ==
  /\ proc = "running" /\ phase # "run"
  /\ proc' = "exited"
  /\ dir' = IF dir = "owned" THEN "gone" ELSE dir
  /\ UNCHANGED <<container, phase, recorded, printed, mode, engine, recordFails>>

Kill ==
  /\ proc = "running" /\ phase # "run"
  /\ proc' = "killed"
  /\ UNCHANGED <<dir, container, phase, recorded, printed, mode, engine, recordFails>>

\* Only an owned dir carries owner.pid and lacks the `kept` marker.
Sweep ==
  /\ proc # "running" /\ dir = "owned"
  /\ dir' = "gone"
  /\ UNCHANGED <<container, proc, phase, recorded, printed, mode, engine, recordFails>>

Stop ==
  /\ phase = "retained" /\ container = "live"
  /\ container' = "stopped"
  /\ UNCHANGED <<dir, proc, phase, recorded, printed, mode, engine, recordFails>>

Restart ==
  /\ phase = "retained" /\ container = "stopped"
  /\ container' = "live"
  /\ UNCHANGED <<dir, proc, phase, recorded, printed, mode, engine, recordFails>>

\* A container removal that fails keeps the record; with Order = FALSE the
\* recorded dirs are removed anyway.
StopTaskFails ==
  /\ phase = "retained" /\ engine /\ container \in {"live", "stopped"}
  /\ dir' = IF ~Order /\ recorded THEN "gone" ELSE dir
  /\ UNCHANGED <<container, proc, phase, recorded, printed, mode, engine, recordFails>>

StopTask ==
  /\ phase = "retained" /\ engine /\ container \in {"live", "stopped"}
  /\ container' = "removed"
  /\ dir' = IF recorded THEN "gone" ELSE dir
  /\ recorded' = FALSE /\ phase' = "stopped"
  /\ UNCHANGED <<proc, printed, mode, engine, recordFails>>

Next == Retain \/ TearDown \/ End \/ Exit \/ Kill \/ Sweep \/ Stop \/ Restart
        \/ StopTaskFails \/ StopTask

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ dir \in {"owned", "kept", "gone"}
  /\ container \in {"live", "stopped", "doomed", "removed"}
  /\ proc \in {"running", "exited", "killed"}
  /\ phase \in {"run", "retained", "doomed", "ended", "stopped"}
  /\ recorded \in BOOLEAN /\ printed \in BOOLEAN
  /\ mode \in {"detach", "keepRunning"} /\ engine \in BOOLEAN
  /\ recordFails \in BOOLEAN

\* A container that is live, or stopped and restartable, still finds the
\* files it mounts.
MountedImpliesExists == container \in {"live", "stopped"} => dir # "gone"

\* A dir taken off the dispose list has an owner: the task record that
\* `stop-task` removes it with, or the notice that names it.
NoLeak == dir = "kept" => (recorded \/ printed)

\* `stop-task` leaves nothing of the wiring behind.
StopReleases == phase = "stopped" => dir = "gone"
=============================================================================
