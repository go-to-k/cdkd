------------------------ MODULE CdkdDeadlineRetry ----------------------------
(* go-to-k/cdkd#8836. A resource operation runs under the per-resource
   deadline (`--resource-timeout`), a `Promise.race`: when it fires, the run
   reports the operation timed out and moves on (rollback, state kept), but
   the work it wraps is not cancelled. The attempt in flight then is the
   accepted residual. The loops the deadline wraps (the engine's `withRetry`,
   `cdkd destroy`'s delete loop, the replaced-copy delete's in-use retry) used
   to keep starting NEW attempts afterwards, mutating AWS behind an outcome
   already reported and keeping the run alive for their whole budget.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retry.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/deployment/superseded-resources.ts

   Code map:
     Fire      the deadline's timer: `enclosingDeadlineExpired()` turns true
               and the caller reports the timeout.
     Fail      an attempt ends with a retryable refusal (`DependencyViolation`).
     Succeed   an attempt ends successfully.
     Retry     the loop backs off and starts the next attempt; with Fix it
               first asks `enclosingDeadlineExpired()` (before and during the
               backoff, and after it).
     GiveUp    the loop rethrows: budget spent, or (Fix) the deadline passed.

   Fix = FALSE is main before #8836. *)
EXTENDS Naturals

CONSTANTS Fix, MaxRetries

VARIABLES phase, budget, timedOut, sendsAfterTimeout
vars == <<phase, budget, timedOut, sendsAfterTimeout>>

TypeOK ==
  /\ phase \in {"running", "failed", "done"}
  /\ budget \in 0..MaxRetries
  /\ timedOut \in BOOLEAN
  /\ sendsAfterTimeout \in 0..MaxRetries

Init ==
  /\ phase = "running"
  /\ budget = MaxRetries
  /\ timedOut = FALSE
  /\ sendsAfterTimeout = 0

Fire ==
  /\ ~timedOut
  /\ phase # "done"
  /\ timedOut' = TRUE
  /\ UNCHANGED <<phase, budget, sendsAfterTimeout>>

Fail ==
  /\ phase = "running"
  /\ phase' = "failed"
  /\ UNCHANGED <<budget, timedOut, sendsAfterTimeout>>

Succeed ==
  /\ phase = "running"
  /\ phase' = "done"
  /\ UNCHANGED <<budget, timedOut, sendsAfterTimeout>>

Retry ==
  /\ phase = "failed"
  /\ budget > 0
  /\ Fix => ~timedOut
  /\ phase' = "running"
  /\ budget' = budget - 1
  /\ sendsAfterTimeout' = IF timedOut THEN sendsAfterTimeout + 1 ELSE sendsAfterTimeout
  /\ UNCHANGED timedOut

GiveUp ==
  /\ phase = "failed"
  /\ \/ budget = 0
     \/ Fix /\ timedOut
  /\ phase' = "done"
  /\ UNCHANGED <<budget, timedOut, sendsAfterTimeout>>

Next == Fire \/ Fail \/ Succeed \/ Retry \/ GiveUp

Spec == Init /\ [][Next]_vars

\* Once the timeout is reported, nothing new is sent behind it.
NoAttemptAfterTimeout == sendsAfterTimeout = 0

\* The fix stops only on the deadline: inside it, a refusal is still retried
\* while budget remains (no early give-up).
NoEarlyGiveUp == (phase = "failed" /\ budget > 0 /\ ~timedOut) => ENABLED Retry
==============================================================================
