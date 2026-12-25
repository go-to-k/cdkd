--------------------- MODULE CdkdRunTaskCredsTeardown ---------------------
(* #8421 review. `cdkd local run-task --profile` writes a credentials file
   (a private temporary directory holding live keys) while it resolves the
   task's credential channels. A SIGINT / SIGTERM runs the teardown, which
   disposes that file and then exits. Before the review round the teardown
   read the file off `channels`, assigned only once the resolution returned.
   A signal after the directory existed and before the resolution returned
   exited with the file left on disk. A signal before the resolution started
   let the body start it during the teardown, after the dispose. Either way
   the body went on to start containers while the teardown ran.

   Cited files:
     src/cli/commands/local-run-task/command.ts
     src/cli/commands/local-profile-credentials-file.ts

   Code map (command.ts unless named):
     Begin    #runTask (Guard: `if (cleanupPromise || state.closing) return;`
              before `channelsInFlight = resolveTaskCredentialChannels(...)`)
     Mkdir    local-profile-credentials-file.ts#writeProfileCredentialsFile (`mkdtemp`, then the write)
     Resolve  #runTask (`channels = await channelsInFlight`); with SkipStart =
              "early" (e2961c05c..19ef07023) a start check followed it here
     Prepare  #runTask, the awaits between the resolution and the start
              (the host-gateway probe, `--image-override`'s build)
     Start    #runTask (SkipStart = "late": the check with no await before the
              runner), then #runEcsTask
     Signal   #onShutdownSignal (`void cleanup().then(() => process.exit(...))`)
     Finish   #runTask (the `finally`'s `await cleanup()`)
     Dispose  #disposeCreds (Await: `channels ?? await channelsInFlight`; off:
              `channels` only)
     Exit     the `process.exit` at #onShutdownSignal once the teardown's later awaits
              (to #cleanup, `flushStdio`) return: the body may still run first

   Configs: R is the code now. R-prefix is the code before the review rounds
   (no fix). R-guard-prefix is e2961c05c (Await, the early start check, no
   Guard). R-start-prefix is 19ef07023 (Await, Guard, the early check).
   R-await-prefix switches off Await alone.

   The --detach health wait (#8403) runs after the runner returned, with the
   signal handlers removed and the file handed to the task record for
   `stop-task`: past this model's end. A --keep-running task retained at the
   teardown hands its file over the same way (#retainTask's `release()`), so
   Dispose models the unretained teardown only.

   Assumptions: a rejected resolution removes its own directory (the writer's
   `onDirRemoved`), so only the success path is modelled; one signal (the
   second one's force-exit is local-creds-guard's Force); the body's
   awaits before `Begin` (the task-role assume, state reads) are one step. *)
EXTENDS Naturals

CONSTANTS Await, Guard, SkipStart  \* SkipStart \in {"none", "early", "late"}
VARIABLES body, dir, teardown, inFlight, lateStart
vars == <<body, dir, teardown, inFlight, lateStart>>

Init == /\ body = "pre"
        /\ dir = "none"
        /\ teardown = "idle"
        /\ inFlight = FALSE
        /\ lateStart = FALSE

Alive == teardown # "exited"

Begin == /\ Alive /\ body = "pre"
         /\ (Guard => teardown = "idle")
         /\ body' = "resolving" /\ inFlight' = TRUE
         /\ UNCHANGED <<dir, teardown, lateStart>>

Mkdir == /\ Alive /\ body = "resolving" /\ dir = "none"
         /\ dir' = "exists"
         /\ UNCHANGED <<body, teardown, inFlight, lateStart>>

Resolve == /\ Alive /\ body = "resolving" /\ dir = "exists"
           /\ body' = "resolved"
           /\ UNCHANGED <<dir, teardown, inFlight, lateStart>>

\* The awaits after the resolution, each a point a signal can fall in. With
\* SkipStart = "early" a check before them stops the body (not enabled).
Prepare == /\ Alive /\ body = "resolved"
           /\ (SkipStart = "early" => teardown = "idle")
           /\ body' = "prepared"
           /\ UNCHANGED <<dir, teardown, inFlight, lateStart>>

\* With SkipStart = "late" the check and the runner call are one step: no
\* await sits between them.
Start == /\ Alive /\ body = "prepared"
         /\ (SkipStart = "late" => teardown = "idle")
         /\ body' = "running"
         /\ lateStart' = (teardown # "idle")
         /\ UNCHANGED <<dir, teardown, inFlight>>

Signal == /\ teardown = "idle"
          /\ teardown' = "running"
          /\ UNCHANGED <<body, dir, inFlight, lateStart>>

Finish == /\ body = "running" /\ teardown = "idle"
          /\ teardown' = "running"
          /\ UNCHANGED <<body, dir, inFlight, lateStart>>

\* `channels` is set once the body passed Resolve. With Await, a resolution in
\* flight is awaited (not enabled until it returns) and its file disposed.
Dispose == /\ teardown = "running"
           /\ (Await /\ inFlight => body # "resolving")
           /\ dir' = IF (body \in {"resolved", "prepared", "running"}) /\ dir = "exists"
                        THEN "removed" ELSE dir
           /\ teardown' = "disposed"
           /\ UNCHANGED <<body, inFlight, lateStart>>

Exit == /\ teardown = "disposed"
        /\ teardown' = "exited"
        /\ UNCHANGED <<body, dir, inFlight, lateStart>>

Next == Begin \/ Mkdir \/ Resolve \/ Prepare \/ Start \/ Signal \/ Finish \/ Dispose \/ Exit
Spec == Init /\ [][Next \/ (~Alive /\ UNCHANGED vars)]_vars

TypeOK == /\ body \in {"pre", "resolving", "resolved", "prepared", "running"}
          /\ dir \in {"none", "exists", "removed"}
          /\ teardown \in {"idle", "running", "disposed", "exited"}
\* Once the process exits, no credentials file is left on disk.
NoStrandedFile == ~Alive => dir # "exists"
\* No container starts after the teardown began.
NoLateStart == ~lateStart
=============================================================================
