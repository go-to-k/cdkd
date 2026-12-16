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
   (slow-cc-operation-timeouts.ts:120-128,152-164). A replacement has an
   UPDATE caller and a CREATE poll. CallerFloor covers both caller kinds.
   R-prefix leaves the UPDATE caller at its global timeout. *)
EXTENDS Naturals

CONSTANTS Bound, Floor, CallerFloor, Headroom, GlobalBudgets
VARIABLES ready, setup, global, elapsed, status
vars == <<ready, setup, global, elapsed, status>>

Init == /\ ready \in (0..Bound) \cup {181}
        /\ setup \in 0..2
        /\ global \in GlobalBudgets
        /\ elapsed = 0
        /\ status = "polling"

Max(a, b) == IF a > b THEN a ELSE b
\* wait.ts:91-96 and resource-budget.ts:26-30 respectively.
PollExpired == elapsed >= Max(90, Floor)
CallerExpired == setup + elapsed >= Max(global, CallerFloor + Headroom)

Poll == /\ status = "polling"
        /\ UNCHANGED <<ready, setup, global>>
        /\ IF CallerExpired
              THEN /\ status' = "lost" /\ UNCHANGED elapsed
              ELSE IF PollExpired
              THEN /\ status' = "abandoned" /\ UNCHANGED elapsed
              ELSE IF elapsed = ready
                      THEN /\ status' = "observed" /\ UNCHANGED elapsed
                      ELSE /\ elapsed' = elapsed + 1 /\ UNCHANGED status

Spec == Init /\ [][Poll \/ (status # "polling" /\ UNCHANGED vars)]_vars
TypeOK == /\ status \in {"polling", "observed", "abandoned", "lost"}
          /\ elapsed \in 0..ready
KeepRequest == status # "lost"
ObserveBoundedCreate == /\ (ready <= Bound => status \notin {"abandoned", "lost"})
                        /\ (status = "observed" => elapsed = ready)
=============================================================================
