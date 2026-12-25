------------------------- MODULE CdkdLocalCredsGuard -------------------------
(* `cdkd local invoke`, `local invoke-agentcore` and `local start-api` with
   `--profile` write a credentials file (live keys) before their own SIGINT /
   SIGTERM handler exists. With no listener, Node's default signal exit runs no
   `finally`. start-api's teardown runs only from its handler, so a startup
   error after the write did not reach it either. A second signal force-exits
   with `process.exit`, which skips the teardown.

   Cited files:
     src/cli/commands/local-profile-credentials-file.ts
     src/cli/commands/local-invoke/command.ts
     src/cli/commands/local-invoke-agentcore/command.ts
     src/cli/commands/local-start-api/command.ts

   Code map:
     Write     local-profile-credentials-file.ts#writeProfileCredentialsFile
               (with Guard, #armRemovalGuard runs right after `mkdtemp`)
     Install   the command's `onShutdownSignals` call
     Signal    a signal with no command handler (SIGINT / SIGTERM before
               Install, SIGHUP in any phase: no command handles it): Node's
               default exit, or with Guard the guard's listener
               (#armRemovalGuard's `onSignal`)
     Teardown  a signal with the command handler: its cleanup begins
     Dispose   the cleanup's `profileCredsFile.dispose()`, then its exit
     Force     the second signal's `process.exit`
     Fail      an error after the write; FinallyDisposes is invoke's
               `finally`, FALSE for start-api before its handler exists
     Done      the run's own end: `finally` disposes

   Configs: G is the code now. G-prefix is invoke before the fix (its `finally`
   covers an error); G-start-prefix is start-api before it, with Signals off so
   the startup error alone is the witness.

   Assumptions: one credentials file; SIGKILL is out of scope; the guard's
   `exit` listener runs on every exit that is not a signal death, so with Guard
   every exit below removes the file. *)
EXTENDS Naturals

CONSTANTS Guard, FinallyDisposes, Signals
VARIABLES phase, file, alive
vars == <<phase, file, alive>>

Init == /\ phase = "pre" /\ file = "none" /\ alive = TRUE

\* What an exit that skips the command's own disposal leaves behind.
Leftover == IF Guard /\ file = "exists" THEN "removed" ELSE file

Write == /\ alive /\ phase = "pre"
         /\ phase' = "written" /\ file' = "exists"
         /\ UNCHANGED alive

Install == /\ alive /\ phase = "written"
           /\ phase' = "handled"
           /\ UNCHANGED <<file, alive>>

Signal == /\ Signals /\ alive
          /\ alive' = FALSE /\ file' = Leftover
          /\ UNCHANGED phase

Teardown == /\ alive /\ phase = "handled"
            /\ phase' = "tearing"
            /\ UNCHANGED <<file, alive>>

Dispose == /\ alive /\ phase = "tearing"
           /\ file' = "removed" /\ alive' = FALSE
           /\ UNCHANGED phase

Force == /\ alive /\ phase = "tearing"
         /\ alive' = FALSE /\ file' = Leftover
         /\ UNCHANGED phase

Fail == /\ alive /\ phase = "written"
        /\ alive' = FALSE
        /\ file' = IF FinallyDisposes THEN "removed" ELSE Leftover
        /\ UNCHANGED phase

Done == /\ alive /\ phase = "handled"
        /\ file' = "removed" /\ alive' = FALSE
        /\ UNCHANGED phase

Next == Write \/ Install \/ Signal \/ Teardown \/ Dispose \/ Force \/ Fail \/ Done
Spec == Init /\ [][Next \/ (~alive /\ UNCHANGED vars)]_vars

TypeOK == /\ phase \in {"pre", "written", "handled", "tearing"}
          /\ file \in {"none", "exists", "removed"}
          /\ alive \in BOOLEAN
\* Once the process exits, no credentials file is left on disk.
NoStrandedFile == ~alive => file # "exists"
=============================================================================
