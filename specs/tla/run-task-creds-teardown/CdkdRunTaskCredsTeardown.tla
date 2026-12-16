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
     Begin    :581-582 (Guard: `if (cleanupPromise || state.closing) return;`
              before `channelsInFlight = resolveTaskCredentialChannels(...)`)
     Mkdir    local-profile-credentials-file.ts:175 (`mkdtemp`, then the write)
     Resolve  :598 (`channels = await channelsInFlight`)
     Start    :601 (SkipStart: `if (cleanupPromise) return;`), then :642
     Signal   :474 (`void cleanup().then(() => process.exit(...))`)
     Finish   :699 (the `finally`'s `await cleanup()`)
     Dispose  :212 (Await: `channels ?? await channelsInFlight`; off:
              `channels` only)
     Exit     the `process.exit` at :474 once the teardown's later awaits
              (to :258, `flushStdio`) return: the body may still run first

   Assumptions: a rejected resolution removes its own directory (the writer's
   `onDirRemoved`), so only the success path is modelled; one signal (the
   second one's force-exit names the file and is out of scope); the body's
   awaits before `Begin` (the task-role assume, state reads) are one step. *)
EXTENDS Naturals

CONSTANTS Await, Guard, SkipStart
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

Start == /\ Alive /\ body = "resolved"
         /\ (SkipStart => teardown = "idle")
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
           /\ dir' = IF (body \in {"resolved", "running"}) /\ dir = "exists"
                        THEN "removed" ELSE dir
           /\ teardown' = "disposed"
           /\ UNCHANGED <<body, inFlight, lateStart>>

Exit == /\ teardown = "disposed"
        /\ teardown' = "exited"
        /\ UNCHANGED <<body, dir, inFlight, lateStart>>

Next == Begin \/ Mkdir \/ Resolve \/ Start \/ Signal \/ Finish \/ Dispose \/ Exit
Spec == Init /\ [][Next \/ (~Alive /\ UNCHANGED vars)]_vars

TypeOK == /\ body \in {"pre", "resolving", "resolved", "running"}
          /\ dir \in {"none", "exists", "removed"}
          /\ teardown \in {"idle", "running", "disposed", "exited"}
\* Once the process exits, no credentials file is left on disk.
NoStrandedFile == ~Alive => dir # "exists"
\* No container starts after the teardown began.
NoLateStart == ~lateStart
=============================================================================
