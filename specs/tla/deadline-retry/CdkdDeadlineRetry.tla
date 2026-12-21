------------------------ MODULE CdkdDeadlineRetry ----------------------------
(* go-to-k/cdkd#8836. A resource operation runs under the per-resource
   deadline (`--resource-timeout`), a `Promise.race`: when it fires, the run
   reports the operation timed out and moves on (rollback, state kept), but
   the work it wraps is not cancelled. The attempt in flight then is the
   accepted residual. The loops the deadline wraps (the engine's `withRetry`,
   `cdkd destroy`'s delete loop, the replaced-copy delete's in-use retry) used
   to keep starting NEW attempts afterwards, mutating AWS behind an outcome
   already reported and keeping the run alive for their whole budget.

   Under `--remove-protection` a delete attempt's compensation asks whether
   the attempt is the loop's LAST (`isTerminalDeleteFailure`): if not, it
   leaves the stripped guard off for the next attempt. A loop that then stops
   on the deadline without telling the compensation leaves the guard stripped
   on a live resource. So the loop answers "final" once per attempt, from its
   budget AND the deadline, and keeps to that answer.

   Scope: the one-loop shape with that shared answer is the destroy loop's.
   `withRetry` and the in-use retry keep no compensation; they only stop once
   the deadline fired, before, during or after a backoff (the Fix = FALSE
   arm's sends are what they no longer make), and `deadline-retry-pbt`
   exercises `withRetry` itself.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retry.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/deployment/superseded-resources.ts
   Code map:
     Late      `deadlineAllowsRetryAfter(delay)` turns false: the next attempt
               could not start before the deadline.
     Fire      the deadline's timer: `enclosingDeadlineExpired()` turns true
               and the caller reports the timeout (late from then on).
     Fail      an attempt ends with a retryable refusal; the compensation asks
               the attempt's `isFinal` and restores the guard iff final.
     Succeed   an attempt ends successfully.
     Retry     the loop backs off and starts the next attempt.
     GiveUp    the loop rethrows its last refusal.
   Fix = FALSE is main before #8836. SharedFinal = FALSE is #8836's first
   cut: the loop stopped on the deadline while the compensation's answer read
   the budget alone. *)
EXTENDS Naturals

CONSTANTS Fix, SharedFinal, MaxRetries

VARIABLES phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped

vars == <<phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped>>

TypeOK ==
  /\ phase \in {"running", "failed", "done"}
  /\ budget \in 0..MaxRetries
  /\ late \in BOOLEAN
  /\ timedOut \in BOOLEAN
  /\ sendsAfterTimeout \in 0..MaxRetries
  /\ finalAnswer \in BOOLEAN
  /\ stripped \in BOOLEAN

Init ==
  /\ phase = "running"
  /\ budget = MaxRetries
  /\ late = FALSE
  /\ timedOut = FALSE
  /\ sendsAfterTimeout = 0
  /\ finalAnswer = FALSE
  \* `--remove-protection` stripped the guard before the first attempt.
  /\ stripped = TRUE

\* What the loop itself decides on, asked at the decision.
LoopStops == budget = 0 \/ (Fix /\ late)

Late ==
  /\ ~late
  /\ phase # "done"
  /\ late' = TRUE
  /\ UNCHANGED <<phase, budget, timedOut, sendsAfterTimeout, finalAnswer, stripped>>

\* With Fix, a loop that answered "not final" did so because more of the
\* deadline was left than its backoff plus `DEADLINE_RETRY_MARGIN_MS`, and it
\* sleeps to the backoff end fixed at that answer (`sleepUntil`), so its next
\* attempt starts before the deadline fires. Only an event loop stalled past
\* the margin breaks that; the code then re-checks the deadline and sends
\* nothing, except under `--remove-protection`, where it still sends the
\* promised attempt (the in-flight residual) rather than stop with the guard
\* left off. This model leaves that stall out.
Fire ==
  /\ ~timedOut
  /\ phase # "done"
  /\ ~(Fix /\ SharedFinal /\ phase = "failed" /\ ~finalAnswer)
  /\ timedOut' = TRUE
  /\ late' = TRUE
  /\ UNCHANGED <<phase, budget, sendsAfterTimeout, finalAnswer, stripped>>

\* The compensation's question, answered at the failure. SharedFinal: the
\* loop's own (memoized) answer; otherwise the budget alone.
Fail ==
  /\ phase = "running"
  /\ LET final == IF SharedFinal THEN LoopStops ELSE budget = 0
     IN /\ finalAnswer' = final
        /\ stripped' = (stripped /\ ~final)
  /\ phase' = "failed"
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout>>

Succeed ==
  /\ phase = "running"
  /\ phase' = "done"
  \* The resource is gone with its guard.
  /\ stripped' = FALSE
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout, finalAnswer>>

\* With SharedFinal the loop keeps to the answer it gave; otherwise it asks
\* again now.
Stops == IF SharedFinal THEN finalAnswer ELSE LoopStops

Retry ==
  /\ phase = "failed"
  /\ ~Stops
  /\ phase' = "running"
  /\ budget' = budget - 1
  /\ sendsAfterTimeout' = IF timedOut THEN sendsAfterTimeout + 1 ELSE sendsAfterTimeout
  /\ UNCHANGED <<late, timedOut, finalAnswer, stripped>>

GiveUp ==
  /\ phase = "failed"
  /\ Stops
  /\ phase' = "done"
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped>>

Next == Late \/ Fire \/ Fail \/ Succeed \/ Retry \/ GiveUp

Spec == Init /\ [][Next]_vars

\* Once the timeout is reported, nothing new is sent behind it.
NoAttemptAfterTimeout == sendsAfterTimeout = 0

\* The fix stops only near the deadline: with time for the backoff, a refusal
\* is still retried while budget remains (no early give-up).
NoEarlyGiveUp == (phase = "failed" /\ budget > 0 /\ ~late /\ ~finalAnswer) => ENABLED Retry

\* A loop that ended never leaves a live resource's guard stripped.
NoGuardLeftStripped == phase = "done" => ~stripped
==============================================================================
