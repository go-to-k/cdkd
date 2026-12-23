----------------------- MODULE CdkdEcsRolloutWait -----------------------
(* Creating an ECS service: the create may be refused while a deleted
   service of the same name drains (go-to-k/cdkd#9029), and the wait for
   steady state may meet a container that starts and exits, which looks
   steady for a moment while ECS leaves the rollout IN_PROGRESS
   (go-to-k/cdkd#9024).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/ecs/service-create.ts

   Code map:
     Create    service-create.ts#createService; a refusal while the old
               service drains is retried on the name-cooldown schedule
               (`RetryDrain`)
     Poll      service-create.ts#settleService, the rollout polls after the
               stability waiter: COMPLETED passes; a poll that finds fewer
               running tasks than desired restarts the grace window
               (`Restart`), or fails the create once the wait limit has
               passed; a grace window that ends passes with a warning

   AWS traits (per run):
     drain     polls the old service still holds the name (0..DrainBound)
     loop      the container exits after each start; it is never up for a
               whole grace window, and its rollout never completes
     slow      a healthy service whose rollout stays IN_PROGRESS
     flaps     polls a healthy service is short of tasks before it is up
     polls     starts at the time the stability waiter took

   Restart = FALSE and RetryDrain = FALSE are main before the fixes. *)
EXTENDS Naturals

CONSTANTS DrainBound, RetryBudget, Grace, Limit, Restart, RetryDrain

VARIABLES drain, loop, slow, flaps, phase, tries, up, grace, polls, result

vars == <<drain, loop, slow, flaps, phase, tries, up, grace, polls, result>>

Init ==
  /\ drain \in 0..DrainBound /\ loop \in BOOLEAN /\ slow \in BOOLEAN
  /\ polls \in 0..(Limit - 1) /\ flaps \in 0..(Limit - 1 - polls)
  /\ phase = "create" /\ tries = 0 /\ up = 0
  /\ grace = Grace /\ result = "none"

Create ==
  /\ phase = "create"
  /\ IF drain = 0
       THEN phase' = "poll" /\ UNCHANGED <<drain, tries, result>>
       ELSE IF RetryDrain /\ tries < RetryBudget
         THEN /\ tries' = tries + 1 /\ drain' = drain - 1
              /\ UNCHANGED <<phase, result>>
         ELSE /\ phase' = "done" /\ result' = "refused"
              /\ UNCHANGED <<drain, tries>>
  /\ UNCHANGED <<loop, slow, flaps, up, grace, polls>>

\* One DescribeServices answer.  `short`: fewer tasks run than desired.
Poll ==
  /\ phase = "poll"
  /\ \E short \in BOOLEAN :
       /\ loop /\ up = Grace - 1 => short
       /\ ~loop => (short <=> flaps > 0)
       /\ flaps' = IF flaps > 0 THEN flaps - 1 ELSE 0
       /\ up' = IF short THEN 0 ELSE IF up < Grace THEN up + 1 ELSE up
       /\ polls' = polls + 1
       /\ LET completed == ~loop /\ ~short /\ ~slow
              left == IF short /\ Restart THEN Grace ELSE grace - 1
          IN /\ grace' = IF left < 0 THEN 0 ELSE left
             /\ IF completed
                  THEN phase' = "done" /\ result' = "created"
                  ELSE IF short /\ Restart /\ polls >= Limit
                    THEN phase' = "done" /\ result' = "failed"
                    ELSE IF left <= 0
                      THEN phase' = "done" /\ result' = "warned"
                      ELSE UNCHANGED <<phase, result>>
  /\ UNCHANGED <<drain, loop, slow, tries>>

Done == phase = "done" /\ UNCHANGED vars

Next == Create \/ Poll \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ drain \in 0..DrainBound /\ flaps \in 0..Limit
  /\ phase \in {"create", "poll", "done"}
  /\ tries \in 0..RetryBudget /\ up \in 0..Grace
  /\ grace \in 0..Grace /\ polls \in 0..(Limit + Grace)
  /\ result \in {"none", "created", "warned", "failed", "refused"}

\* A service whose container keeps exiting is never reported as deployed.
NoCrashLoopPassed == loop => result \notin {"created", "warned"}
\* A service that comes up is never failed, however slow its rollout.
HealthyNeverFailed == ~loop => result # "failed"
\* A name a drained service releases in time never fails the create.
DrainWaitedOut == result # "refused"
=============================================================================
