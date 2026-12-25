---------------------- MODULE CdkdLateRoleRefusal ----------------------
(* #9346. ECS accepts CreateService / UpdateService, and only later fails the
   deployment because it cannot assume a role written seconds before. The
   provider deletes a service it has just created, or leaves an updated one,
   and the engine sends the request again only for a role this run wrote.

   Cited files:
     src/deployment/retry.ts
     src/deployment/retryable-errors/late-role-refusal.ts
     src/deployment/retryable-errors/fresh-principal-provenance.ts
     src/provisioning/providers/ecs/unassumed-roles.ts
     src/provisioning/providers/ecs/service-create.ts
     src/provisioning/providers/ecs/service-update.ts

   Send     service-create.ts#sendCreate, refused while the deleted service
            drains and sent again once ECS releases the name
            (service-create.ts#drainingNameWait); service-update.ts#sendUpdate,
            forced when ECS started no deployment for it (Force).
   Verdict  service-create.ts#settleService; the role from
            unassumed-roles.ts#unassumedRolesOf.
   Cleanup  a create's DeleteServiceCommand. When AWS refuses it the error is
            not `resendable`: a create sent again would adopt the failed service.
   Retry    retry.ts#withRetry: the role is one this run wrote
            (fresh-principal-provenance.ts#roleWrittenAt), the budget
            LATE_ROLE_REFUSAL_MAX_RETRIES is left, and neither Ctrl-C nor
            --resource-timeout has ended the resource (Stop).

   Traits: pc, ticks until the role can be assumed; fresh, this run wrote it;
   genuine, it never can be, which cdkd cannot tell from a slow one;
   rollsBack, ECS returns an updated service to its old deployment.
   A tick is at least one retry's back-off.

   Not modelled: the 120 s window (FRESH_PRINCIPAL_OPAQUE_WINDOW_MS) in which
   the request must have been accepted. The code retries less than the model
   when a rollout outlasts it. *)
EXTENDS Naturals

CONSTANTS Bound, Budget, Force

VARIABLES op, fresh, genuine, rollsBack, deleteFails, pc, aws, tm, sent, phase,
          result, stopped, adopted, sentAfterStop
traits == <<op, fresh, genuine, rollsBack, deleteFails>>
vars == <<traits, pc, aws, tm, sent, phase, result, stopped, adopted, sentAfterStop>>

Init == /\ op \in {"create", "update"}
        /\ fresh \in BOOLEAN /\ genuine \in BOOLEAN
        /\ rollsBack \in BOOLEAN /\ deleteFails \in BOOLEAN
        /\ pc \in 0..Bound
        /\ aws = (IF op = "create" THEN "none" ELSE "steady") /\ tm = 0
        /\ sent = 0 /\ phase = "send" /\ result = "none"
        /\ stopped = FALSE /\ adopted = FALSE /\ sentAfterStop = FALSE

Tick == /\ pc > 0 \/ tm > 0
        /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
        /\ tm' = IF tm > 0 THEN tm - 1 ELSE 0
        /\ aws' = IF tm = 1 /\ aws = "draining" THEN "none" ELSE aws
        /\ UNCHANGED <<traits, sent, phase, result, stopped, adopted, sentAfterStop>>

Stop == /\ ~stopped /\ phase # "done"
        /\ stopped' = TRUE
        /\ UNCHANGED <<traits, pc, aws, tm, sent, phase, result, adopted, sentAfterStop>>

\* A draining name refuses the create, which changes nothing (Tick frees it).
Send == /\ phase = "send" /\ aws # "draining"
        /\ sent' = sent + 1 /\ phase' = "settle"
        /\ adopted' = (adopted \/ (op = "create" /\ aws # "none"))
        /\ sentAfterStop' = (sentAfterStop \/ (stopped /\ sent > 0))
        \* The failed deployment is still the service's own: ECS starts no other
        \* for the same request unless it is forced.
        /\ aws' = IF op = "update" /\ aws = "failed" /\ ~Force THEN "failed" ELSE "rolling"
        /\ UNCHANGED <<traits, pc, tm, result, stopped>>

Verdict == /\ phase = "settle" /\ aws = "rolling"
           /\ aws' = IF genuine \/ pc > 0 THEN "failed" ELSE "steady"
           /\ UNCHANGED <<traits, pc, tm, sent, phase, result, stopped, adopted, sentAfterStop>>

Settled == /\ phase = "settle" /\ aws = "steady"
           /\ phase' = "done" /\ result' = "ok"
           /\ UNCHANGED <<traits, pc, aws, tm, sent, stopped, adopted, sentAfterStop>>

Cleanup == /\ phase = "settle" /\ aws = "failed"
           /\ phase' = "retry"
           /\ IF op = "create" /\ ~deleteFails
                THEN aws' = "draining" /\ tm' = 1
                ELSE /\ aws' = IF op = "update" /\ rollsBack THEN "steady" ELSE "failed"
                     /\ UNCHANGED tm
           /\ UNCHANGED <<traits, pc, sent, result, stopped, adopted, sentAfterStop>>

Resendable == op = "update" \/ ~deleteFails

Retry == /\ phase = "retry" /\ ~stopped
         /\ Resendable /\ fresh /\ sent <= Budget
         /\ phase' = "backoff"
         /\ UNCHANGED <<traits, pc, aws, tm, sent, result, stopped, adopted, sentAfterStop>>

\* The back-off lasts at least one tick, when anything is still pending.
BackoffOver == /\ phase = "backoff" /\ ~stopped
               /\ phase' = "send"
               /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
               /\ tm' = IF tm > 0 THEN tm - 1 ELSE 0
               /\ aws' = IF tm = 1 /\ aws = "draining" THEN "none" ELSE aws
               /\ UNCHANGED <<traits, sent, result, stopped, adopted, sentAfterStop>>

GiveUp == /\ \/ phase = "retry" /\ (stopped \/ ~Resendable \/ ~fresh \/ sent > Budget)
             \/ phase \in {"backoff", "send"} /\ stopped /\ sent > 0
          /\ phase' = "done" /\ result' = "fail"
          /\ UNCHANGED <<traits, pc, aws, tm, sent, stopped, adopted, sentAfterStop>>

Next == Tick \/ Stop \/ Send \/ Verdict \/ Settled \/ Cleanup \/ Retry \/ BackoffOver \/ GiveUp
Spec == Init /\ [][Next]_vars

TypeOK == /\ aws \in {"none", "rolling", "steady", "failed", "draining"}
          /\ phase \in {"send", "settle", "retry", "backoff", "done"}
          /\ result \in {"none", "ok", "fail"} /\ sent \in 0..(Budget + 1)

\* Slow propagation of a role this run wrote never fails the deploy.
NoPropagationFailureSurfaced ==
  result = "fail" => (genuine \/ ~fresh \/ stopped \/ ~Resendable)
\* A role this run did not write is tried once.
OldRoleOnce == ~fresh => sent <= 1
\* A create never meets the service an earlier attempt left behind.
NoAdoptedLeftover == ~adopted
\* A failed update never costs the user the service.
UpdateKeepsService == op = "update" => aws \notin {"none", "draining"}
FailedCreateLeavesNothing ==
  (op = "create" /\ result = "fail" /\ ~deleteFails) => aws \in {"none", "draining"}
=========================================================================
