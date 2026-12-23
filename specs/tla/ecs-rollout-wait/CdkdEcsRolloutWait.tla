----------------------- MODULE CdkdEcsRolloutWait -----------------------
(* Creating an ECS service: the create may be refused while a deleted
   service of the same name drains (go-to-k/cdkd#9029), and the wait for
   steady state may meet tasks that keep exiting or failing their health
   checks, which look steady by count while ECS leaves the rollout
   IN_PROGRESS (go-to-k/cdkd#9024).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/ecs/service-create.ts
     src/provisioning/providers/ecs/shared.ts

   Code map:
     Create    service-create.ts#createService; a refusal while the old
               service drains waits until the name is released, then the
               create is sent once more (`WaitDrain`)
     Stable    service-create.ts#settleService, the stability waiter, which
               succeeds at any time within the limit
     Poll      service-create.ts#settleService, the rollout polls: COMPLETED
               passes; the limit fails the create, but no sooner than
               shared.ts#ROLLOUT_GRACE_MS after the waiter (`NeedComplete`)

   AWS traits (per run):
     drain     ticks the old service still holds the name; the model lets
               the create wait them all out, the code stops at a limit
     broken    the tasks keep stopping or fail their health checks; the
               rollout never completes
     lag       ticks a healthy rollout needs after the service is stable

   A service whose rollout bakes (shared.ts#rolloutBakes) is not modelled:
   it keeps the behavior of NeedComplete = FALSE.

   NeedComplete = FALSE (a warning passes after Grace) and WaitDrain = FALSE
   are main before the fixes. *)
EXTENDS Naturals

CONSTANTS DrainBound, Grace, Limit, NeedComplete, WaitDrain

VARIABLES drain, broken, lag, phase, time, ends, result

vars == <<drain, broken, lag, phase, time, ends, result>>

Init ==
  /\ drain \in 0..DrainBound /\ broken \in BOOLEAN /\ lag \in 0..Limit
  /\ phase = "create" /\ time = 0 /\ ends = 0 /\ result = "none"

Create ==
  /\ phase = "create"
  /\ IF drain = 0
       THEN phase' = "stable" /\ UNCHANGED <<drain, result>>
       ELSE IF WaitDrain
         THEN drain' = drain - 1 /\ UNCHANGED <<phase, result>>
         ELSE phase' = "done" /\ result' = "refused" /\ UNCHANGED drain
  /\ UNCHANGED <<broken, lag, time, ends>>

\* The waiter succeeds at `t`; the polls get what is left of the limit,
\* at least Grace.
Stable ==
  /\ phase = "stable"
  /\ \E t \in 0..Limit :
       /\ time' = t
       /\ ends' = IF NeedComplete /\ t + Grace < Limit THEN Limit ELSE t + Grace
  /\ phase' = "poll"
  /\ UNCHANGED <<drain, broken, lag, result>>

Poll ==
  /\ phase = "poll"
  /\ IF ~broken /\ lag = 0
       THEN phase' = "done" /\ result' = "created" /\ UNCHANGED <<lag, time>>
       ELSE IF time >= ends
         THEN /\ phase' = "done"
              /\ result' = IF NeedComplete THEN "failed" ELSE "warned"
              /\ UNCHANGED <<lag, time>>
         ELSE /\ time' = time + 1
              /\ lag' = IF lag > 0 THEN lag - 1 ELSE 0
              /\ UNCHANGED <<phase, result>>
  /\ UNCHANGED <<drain, broken, ends>>

Done == phase = "done" /\ UNCHANGED vars

Next == Create \/ Stable \/ Poll \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ drain \in 0..DrainBound /\ broken \in BOOLEAN /\ lag \in 0..Limit
  /\ phase \in {"create", "stable", "poll", "done"}
  /\ time \in 0..(Limit + Grace) /\ ends \in 0..(Limit + Grace)
  /\ result \in {"none", "created", "warned", "failed", "refused"}

\* A service whose tasks never come up healthy is never reported deployed.
NoBrokenPassed == broken => result \notin {"created", "warned"}
\* A healthy service fails only when its rollout was still going at the
\* limit, with at least Grace given after it turned stable.
HealthyFailsOnlyAtLimit ==
  (~broken /\ result = "failed") => (lag > 0 /\ time >= Limit)
\* A draining name never fails the create while the drain ends.
DrainWaitedOut == result # "refused"
=============================================================================
