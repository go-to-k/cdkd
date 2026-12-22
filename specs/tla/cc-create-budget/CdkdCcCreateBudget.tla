------------------------- MODULE CdkdCcCreateBudget -------------------------
(* #8385. A Cloud Control CREATE waits for EFS initial replication. Both
   file systems can be available before it succeeds. Abandoning the poll
   after 900 s left replication running when rollback tried to delete the
   destination.

   Cited files:
     src/provisioning/slow-cc-operation-timeouts.ts
     src/provisioning/cloud-control/wait.ts
     src/deployment/deploy-engine/resource-budget.ts

   Each tick represents ten seconds. Ready is the first poll that can see
   success, rounded up. Bound covers the observed 943 s and one poll of
   slack. It is not an AWS guarantee. Setup charges the outer deadline
   up to two extra ticks before polling starts. No outage, cancellation
   or explicit per-type override. A stalled request outlives the poll.
   Its timeout carries the request token, but a caller timeout loses it.
   The caller keeps the original 15-minute margin for setup and reporting
   (slow-cc-operation-timeouts.ts#SLOW_CC_OPERATION_TIMEOUTS,
   #slowCcOperationTimeoutMs). A replacement has an
   UPDATE caller and a CREATE poll. CallerFloor covers both caller kinds.
   R-prefix leaves the UPDATE caller at its global timeout.

   #8728 adds the explicit per-type override (Explicit, in ticks; 0 is
   none), which wins at the caller, and the fix (Fixed): the poll cap also
   takes the explicit value (innerWaitCapMs), a CREATE poll abandons with
   its token Guard ticks before the caller's deadline, and the failed
   deploy's own rollback re-polls an abandoned CREATE before deleting what
   it depends on (rollback/own-pending-creates.ts). Before the fix the
   rollback deleted those resources while the create still ran (blocked).
   Further cited files:
     src/provisioning/resource-timeout-registry.ts
     src/deployment/deploy-engine/execute/rollback-after-failure.ts
     src/deployment/deploy-engine/rollback/own-pending-creates.ts
     src/deployment/cc-pending-requests.ts

   #8770: the CREATE can be a REPLACEMENT's new copy (an UPDATE row). Its
   abandoned token was journaled only for a plain CREATE, so a replacement's
   was lost (Replacements, JournalsReplacement). The fix journals it beside
   the record it replaces (execute/provision-node.ts), and the settle turns
   it into that replacement's orphan.
   Further cited file:
     src/deployment/deploy-engine/execute/provision-node.ts

   #8869: with no --resource-timeout, every Cloud Control type polls for
   Derived ticks (ccOperationBudget: the registry handler's own timeout,
   absent = 120 min, at most 120 min), and the caller's deadline is 90 ticks
   above it, counted from when the CREATE starts (raiseDefaultDeadline). X runs it with Bound = 285, the slowest measured create
   (47.5 min, AWS::MSK::Cluster); E-prefix (Derived = 0) is the flat cap
   every type outside the hand-written table had.
   Further cited files:
     src/deployment/optional-resource-deadline.ts
     src/provisioning/cloud-control/handler-settle.ts *)
EXTENDS Naturals

CONSTANTS Bound, Floor, CallerFloor, Headroom, GlobalBudgets, Explicits, Fixed, Guard,
          Replacements, JournalsReplacement, Derived
VARIABLES ready, setup, global, explicit, elapsed, status, rollback, replacement
vars == <<ready, setup, global, explicit, elapsed, status, rollback, replacement>>

Max(a, b) == IF a > b THEN a ELSE b
\* A create that outlives every poll cap: one tick past the longest.
Stalled == Max(180, Max(Floor, Derived)) + 1

Init == /\ ready \in (0..Bound) \cup {Stalled}
        /\ setup \in 0..2
        /\ global \in GlobalBudgets
        /\ explicit \in Explicits
        /\ elapsed = 0
        /\ status = "polling"
        /\ rollback = "none"
        /\ replacement \in Replacements

\* An explicit value replaces the derived budget, never a floor.
DerivedPoll == IF explicit = 0 THEN Derived ELSE 0
DerivedCaller == IF explicit = 0 /\ Derived > 0 THEN Derived + 90 ELSE 0
\* wait.ts (ccPollCapMs) and resource-budget.ts respectively.
PollCap == IF Fixed THEN Max(Max(90, Floor), Max(explicit, DerivedPoll)) ELSE Max(90, Floor)
CallerBudget == IF explicit > 0 THEN explicit ELSE Max(Max(global, CallerFloor + Headroom), DerivedCaller)
PollExpired == elapsed >= PollCap
CallerExpired == setup + elapsed >= CallerBudget
\* wait.ts createDeadlineHeadroomMs: after the first poll only.
GuardFires == Fixed /\ elapsed > 0 /\ CallerBudget - (setup + elapsed) <= Guard

\* provision-node.ts: an abandoned token is journaled for a plain CREATE, and
\* (#8770) for a replacement's only with JournalsReplacement.
Abandoned == IF replacement /\ ~JournalsReplacement THEN "lost" ELSE "abandoned"

Poll == /\ status = "polling"
        /\ UNCHANGED <<ready, setup, global, explicit, rollback, replacement>>
        /\ IF GuardFires
              THEN /\ status' = Abandoned /\ UNCHANGED elapsed
              ELSE IF CallerExpired
              THEN /\ status' = "lost" /\ UNCHANGED elapsed
              ELSE IF PollExpired
              THEN /\ status' = Abandoned /\ UNCHANGED elapsed
              ELSE IF elapsed = ready
                      THEN /\ status' = "observed" /\ UNCHANGED elapsed
                      ELSE /\ elapsed' = elapsed + 1 /\ UNCHANGED status

\* The automatic rollback of the failed deploy. Before the fix it deleted the
\* resources the create depends on while the create still ran. With it, the
\* rollback re-polls first (one more poll budget, no caller deadline): a
\* create that ends is followed (its resource deleted first). One that still
\* has not ended stays journaled for the next run, and the rollback goes on to
\* delete what it depends on, blocked as before.
Rollback == /\ status = "abandoned" /\ rollback = "none"
            /\ rollback' = IF Fixed /\ ready <= elapsed + PollCap THEN "followed" ELSE "blocked"
            /\ UNCHANGED <<ready, setup, global, explicit, elapsed, status, replacement>>

Spec == Init /\ [][Poll \/ Rollback \/ (status # "polling" /\ UNCHANGED vars)]_vars
TypeOK == /\ status \in {"polling", "observed", "abandoned", "lost"}
          /\ elapsed \in 0..ready
          /\ rollback \in {"none", "blocked", "followed"}
KeepRequest == status # "lost"
ObserveBoundedCreate == /\ (explicit = 0 /\ ready <= Bound => status \notin {"abandoned", "lost"})
                        /\ (status = "observed" => elapsed = ready)
\* #8728: a create that ends inside the user's explicit budget, less setup
\* and the guard, is observed.
ObserveWithinExplicit ==
  (explicit > 0 /\ ready + 2 + Guard < explicit) => status \notin {"abandoned", "lost"}
\* #8728: the rollback deletes what an abandoned create depends on only when
\* that create outlives one more full poll budget.
RollbackFollowsCreate == rollback = "blocked" => ready > elapsed + PollCap
=============================================================================
