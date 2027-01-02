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

   Scope: the one-loop shape with that shared answer is the destroy loop's and,
   under `--remove-protection`, `deleteWithRollbackRetry`'s. Every other
   `withRetry` and the in-use retry keep no compensation; they only stop once
   the deadline fired, before, during or after a backoff (the Fix = FALSE
   arm's sends are what they no longer make), and `deadline-retry-pbt`
   exercises `withRetry` itself.

   go-to-k/cdkd#8837 adds a provider's own poll or retry loop beside it: a
   sleep, then the next send. Its stop is the shared one (`deadlineSleep`, a
   waiter's abort signal, `withRetry`'s `stopAtResourceDeadline`), and a
   cleanup that must finish (a failed create's remnant delete, a compensation
   restore) runs under `continueAfterDeadline`. SleepStops = FALSE is main
   before #8837 (the provider loop polls on behind the reported timeout);
   KeepGoing = FALSE is the stop applied to the cleanup too, which then
   abandons a remnant. A two-half change whose midpoint is worse than
   either end (a detach then an attach, a disable then an enable) runs
   through `runSwap`: checked once before the first half, then the second
   half (or, on a failure, the restore) runs past the deadline; the pair
   below models both as "restored". RestoreKeepGoing = FALSE is that half
   stopped at the deadline, which strands the change.

   go-to-k/cdkd#9055 adds a delete no resource row encloses: a replaced
   resource's old copy (the post-success cleanup pass, or a copy an earlier
   deploy kept), a failed create's leftover, a create only the token ledger
   names. OwnScope = FALSE is main before #9055: the delete ran with no
   deadline, so its loop, which stops on the enclosing deadline, never saw one
   and sent on past `--resource-timeout`.

   go-to-k/cdkd#9134: AWS may throttle that delete, and Cloud Control reports
   its handler's throttle only as a status message.  RetryThrottle = FALSE is
   main before #9134: the loop re-sent an in-use refusal only, so one throttle
   left the old copy to the next deploy with its budget and time unspent.

   go-to-k/cdkd#9247: a wait the run awaits has to keep the process alive.
   WaitHolds = FALSE is main before #9247: the backoff of a guard read AWS
   throttled ran on an unref'd timer, so with nothing else in flight Node's
   event loop drained and the process ended there, the lock still held.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retry.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/deployment/superseded-resources.ts
     src/deployment/retryable-errors/transient.ts
     src/deployment/resource-deadline.ts
     src/deployment/own-delete-deadline.ts
     src/deployment/rollback-executor/replay-retry.ts
     src/deployment/deploy-engine/superseded-retry.ts
     src/deployment/guard-read-retry.ts
     src/provisioning/providers/fsx-filesystem/lifecycle.ts
     src/provisioning/providers/emr-cluster/delete.ts
     src/provisioning/providers/emr-instance-fleet-config/wait.ts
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
     PollStep  a provider loop's sleep or read ends: `deadlineSleep` throws
               once the deadline fired, and so do `throwIfDeadlineExpired`
               right before the loop's next write and `deadlineWaiterConfig`'s
               guarded `send` before a waiter's next poll; else the next poll
               or re-send goes out.
     CleanupStep  one send of a cleanup's loop; under `continueAfterDeadline`
               its sleeps ignore the deadline.
     PairChange   the change (a detach, a disable), after its one
               `throwIfDeadlineExpired()`.
     PairRestore  its second half (or restore): a re-attach, a re-enable.
     CopyLimit    `withOwnDeleteDeadline`: the time has passed since that delete
                  started; under OwnScope the deadline fires then.
     CopyStep     one refused send of that delete's loop (`retryWhileInUse`):
                  in use, or throttled (`isThrottleRefusal`).
     CopyEnd      the delete succeeds, or its loop spent its budget.
     GuardThrottled  a guard read is throttled and backs off (`backoffSleep`).
     GuardWake    the backoff ends and the read is sent again.
     GuardAnswer  the read answers.
     LoopDrains   the process exits: no request or ref'd timer is pending.
   Fix = FALSE is main before #8836. SharedFinal = FALSE is #8836's first
   cut: the loop stopped on the deadline while the compensation's answer read
   the budget alone. *)
EXTENDS Naturals

CONSTANTS Fix, SharedFinal, MaxRetries, SleepStops, KeepGoing, RestoreKeepGoing,
          OwnScope, RetryThrottle, WaitHolds

VARIABLES phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped,
          poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, pair,
          copy, copyBudget, copyPastLimit, copySendsPastLimit, guard

vars == <<phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped,
          poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, pair,
          copy, copyBudget, copyPastLimit, copySendsPastLimit, guard>>

copyVars == <<copy, copyBudget, copyPastLimit, copySendsPastLimit, guard>>

loopVars == <<poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, pair, copyVars>>

TypeOK ==
  /\ phase \in {"running", "failed", "done"}
  /\ budget \in 0..MaxRetries
  /\ late \in BOOLEAN
  /\ timedOut \in BOOLEAN
  /\ sendsAfterTimeout \in 0..MaxRetries
  /\ finalAnswer \in BOOLEAN
  /\ stripped \in BOOLEAN
  /\ poll \in {"sleeping", "stopped", "ended"}
  /\ pollBudget \in 0..MaxRetries
  /\ pollSendsAfterTimeout \in 0..MaxRetries
  /\ cleanup \in {"running", "done", "abandoned"}
  /\ cleanupBudget \in 0..MaxRetries
  /\ pair \in {"idle", "skipped", "changed", "restored", "stranded"}
  /\ copy \in {"deleting", "stopped", "ended", "throttledOut"}
  /\ copyBudget \in 0..MaxRetries
  /\ copyPastLimit \in BOOLEAN
  /\ copySendsPastLimit \in 0..MaxRetries
  /\ guard \in {"reading", "backingOff", "answered", "cutOff"}

Init ==
  /\ phase = "running"
  /\ budget = MaxRetries
  /\ late = FALSE
  /\ timedOut = FALSE
  /\ sendsAfterTimeout = 0
  /\ finalAnswer = FALSE
  \* `--remove-protection` stripped the guard before the first attempt.
  /\ stripped = TRUE
  \* The provider loop sent its first call and sleeps before the next.
  /\ poll = "sleeping"
  /\ pollBudget = MaxRetries
  /\ pollSendsAfterTimeout = 0
  \* A cleanup loop (a failed create's remnant delete) is under way.
  /\ cleanup = "running"
  /\ cleanupBudget = MaxRetries
  \* An operation about to make a change it undoes after.
  /\ pair = "idle"
  \* The unenclosed delete sent its first call.
  /\ copy = "deleting"
  /\ copyBudget = MaxRetries
  /\ copyPastLimit = FALSE
  /\ copySendsPastLimit = 0
  \* A guard read (before a revert, a name check) is in flight.
  /\ guard = "reading"

\* What the loop itself decides on, asked at the decision.
LoopStops == budget = 0 \/ (Fix /\ late)

Late ==
  /\ ~late
  /\ phase # "done"
  /\ late' = TRUE
  /\ UNCHANGED <<phase, budget, timedOut, sendsAfterTimeout, finalAnswer, stripped>>
  /\ UNCHANGED loopVars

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
  /\ UNCHANGED loopVars

\* The compensation's question, answered at the failure. SharedFinal: the
\* loop's own (memoized) answer; otherwise the budget alone.
Fail ==
  /\ phase = "running"
  /\ LET final == IF SharedFinal THEN LoopStops ELSE budget = 0
     IN /\ finalAnswer' = final
        /\ stripped' = (stripped /\ ~final)
  /\ phase' = "failed"
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout>>
  /\ UNCHANGED loopVars

Succeed ==
  /\ phase = "running"
  /\ phase' = "done"
  \* The resource is gone with its guard.
  /\ stripped' = FALSE
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout, finalAnswer>>
  /\ UNCHANGED loopVars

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
  /\ UNCHANGED loopVars

GiveUp ==
  /\ phase = "failed"
  /\ Stops
  /\ phase' = "done"
  /\ UNCHANGED <<budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped>>
  /\ UNCHANGED loopVars

oldVars == <<phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer, stripped>>

\* The provider loop's sleep ends. SleepStops: `deadlineSleep` throws a
\* not-gone, non-retryable stop once the deadline fired, and the loop sends
\* nothing more; otherwise it sends again, counted when behind the timeout.
PollStep ==
  /\ poll = "sleeping"
  /\ IF SleepStops /\ timedOut
       THEN /\ poll' = "stopped"
            /\ UNCHANGED <<pollBudget, pollSendsAfterTimeout>>
       ELSE /\ pollBudget > 0
            /\ pollBudget' = pollBudget - 1
            /\ pollSendsAfterTimeout' =
                 IF timedOut THEN pollSendsAfterTimeout + 1 ELSE pollSendsAfterTimeout
            /\ poll' = "sleeping"
  /\ UNCHANGED <<oldVars, cleanup, cleanupBudget, pair, copyVars>>

\* The poll saw its answer, or ran out of its own budget.
PollEnd ==
  /\ poll = "sleeping"
  /\ poll' = "ended"
  /\ UNCHANGED <<oldVars, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, pair, copyVars>>

\* One wait and send of the cleanup. Its sleep is the same shared one: only
\* `continueAfterDeadline` (KeepGoing) keeps it going past the deadline.
CleanupStep ==
  /\ cleanup = "running"
  /\ IF SleepStops /\ timedOut /\ ~KeepGoing
       THEN /\ cleanup' = "abandoned"
            /\ UNCHANGED cleanupBudget
       ELSE IF cleanupBudget = 0
              THEN /\ cleanup' = "done"
                   /\ UNCHANGED cleanupBudget
              ELSE /\ cleanupBudget' = cleanupBudget - 1
                   \* Some attempt deletes the remnant.
                   /\ cleanup' \in {"running", "done"}
  /\ UNCHANGED <<oldVars, poll, pollBudget, pollSendsAfterTimeout, pair, copyVars>>

\* The change is checked once: past the deadline it is never made.
PairChange ==
  /\ pair = "idle"
  /\ pair' = IF timedOut THEN "skipped" ELSE "changed"
  /\ UNCHANGED <<oldVars, poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, copyVars>>

\* The second half (or restore) of a change made: under `runSwap`
\* (RestoreKeepGoing) it is sent whenever it comes.
PairRestore ==
  /\ pair = "changed"
  /\ pair' = IF timedOut /\ ~RestoreKeepGoing THEN "stranded" ELSE "restored"
  /\ UNCHANGED <<oldVars, poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, copyVars>>

rowVars == <<oldVars, poll, pollBudget, pollSendsAfterTimeout, cleanup, cleanupBudget, pair>>

CopyLimit ==
  /\ copy = "deleting"
  /\ ~copyPastLimit
  /\ copyPastLimit' = TRUE
  /\ UNCHANGED <<rowVars, copy, copyBudget, copySendsPastLimit, guard>>

\* The loop already stops on an enclosing deadline (Fix); OwnScope is whether
\* there is one.
CopyStep ==
  /\ copy = "deleting"
  /\ IF OwnScope /\ copyPastLimit
       THEN /\ copy' = "stopped"
            /\ UNCHANGED <<copyBudget, copySendsPastLimit>>
       ELSE /\ copyBudget > 0
            /\ copyBudget' = copyBudget - 1
            /\ copySendsPastLimit' =
                 IF copyPastLimit THEN copySendsPastLimit + 1 ELSE copySendsPastLimit
            /\ \E throttled \in BOOLEAN :
                 copy' = IF throttled /\ ~RetryThrottle THEN "throttledOut" ELSE "deleting"
  /\ UNCHANGED <<rowVars, copyPastLimit, guard>>

CopyEnd ==
  /\ copy = "deleting"
  /\ copy' = "ended"
  /\ UNCHANGED <<rowVars, copyBudget, copyPastLimit, copySendsPastLimit, guard>>

guardRest == <<rowVars, copy, copyBudget, copyPastLimit, copySendsPastLimit>>

GuardThrottled ==
  /\ guard = "reading"
  /\ guard' = "backingOff"
  /\ UNCHANGED guardRest

GuardWake ==
  /\ guard = "backingOff"
  /\ guard' = "reading"
  /\ UNCHANGED guardRest

GuardAnswer ==
  /\ guard = "reading"
  /\ guard' = "answered"
  /\ UNCHANGED guardRest

\* Every other loop of the run has ended, so only the backoff's timer is left.
LoopDrains ==
  /\ guard = "backingOff"
  /\ ~WaitHolds
  /\ phase = "done"
  /\ poll # "sleeping" /\ cleanup # "running" /\ copy # "deleting"
  /\ guard' = "cutOff"
  /\ UNCHANGED guardRest

Next == Late \/ Fire \/ Fail \/ Succeed \/ Retry \/ GiveUp \/ PollStep \/ PollEnd \/ CleanupStep
          \/ PairChange \/ PairRestore
          \/ CopyLimit \/ CopyStep \/ CopyEnd
          \/ GuardThrottled \/ GuardWake \/ GuardAnswer \/ LoopDrains

Spec == Init /\ [][Next]_vars

\* #9952: one tick per poll. MaxRetries is the initial wait budget after
\* reserving headroom. The old test charged elapsed ticks a second time.
ElapsedPoll(fixed) ==
  /\ poll = "sleeping"
  /\ LET elapsed == MaxRetries - pollBudget
         cap == IF fixed THEN MaxRetries ELSE pollBudget
     IN IF elapsed < cap
        THEN /\ pollBudget' = pollBudget - 1 /\ UNCHANGED poll
        ELSE /\ poll' = "stopped" /\ UNCHANGED pollBudget
  /\ UNCHANGED <<phase, budget, late, timedOut, sendsAfterTimeout, finalAnswer,
                 stripped, pollSendsAfterTimeout, cleanup, cleanupBudget, pair, copyVars>>

ElapsedSpec == Init /\ [][ElapsedPoll(Fix)]_vars
NoEarlyPollTimeout == poll = "stopped" => pollBudget = 0

\* Once the timeout is reported, nothing new is sent behind it.
NoAttemptAfterTimeout == sendsAfterTimeout = 0

\* The fix stops only near the deadline: with time for the backoff, a refusal
\* is still retried while budget remains (no early give-up).
NoEarlyGiveUp == (phase = "failed" /\ budget > 0 /\ ~late /\ ~finalAnswer) => ENABLED Retry

\* A loop that ended never leaves a live resource's guard stripped.
NoGuardLeftStripped == phase = "done" => ~stripped

\* go-to-k/cdkd#8837: a provider's own loop sends nothing behind the timeout.
NoPollAfterTimeout == pollSendsAfterTimeout = 0

\* A cleanup that must finish is never cut off by the deadline.
NoCleanupAbandoned == cleanup # "abandoned"

\* A change made for the operation is never left without its restore.
NoChangeStranded == pair # "stranded"

\* go-to-k/cdkd#9055: `--resource-timeout` ends a delete no row encloses too.
NoCopySendPastLimit == copySendsPastLimit = 0

\* go-to-k/cdkd#9134: a throttle does not end that delete while it may re-send.
NoCopyLeftOverThrottle == copy # "throttledOut"

\* go-to-k/cdkd#9247: the process never ends inside a wait the run awaits.
NoRunCutOff == guard # "cutOff"
==============================================================================
