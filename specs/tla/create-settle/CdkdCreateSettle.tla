------------------------- MODULE CdkdCreateSettle -------------------------
(* A provider create whose call AWS ACCEPTS and whose resource then fails
   asynchronously while a permission it was just granted propagates: the
   EventBridge Pipes create (go-to-k/cdkd#7652).  `CreatePipe` succeeds; about
   13 s later the pipe reads CREATE_FAILED with StateReason "The provided
   customer role does not have permissions to call ReceiveMessage on SQS"
   when the role's policy was written a second before.  The engine's create
   retry (traits/CdkdTraits.tla, trait 1) never sees it: the failure is
   raised by the settle wait, after the call returned, and is non-retryable.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/analyzer/dag-builder.ts
     src/provisioning/providers/pipes/create.ts
     src/provisioning/providers/pipes/settle.ts
     src/provisioning/providers/pipes/shared.ts
     src/provisioning/status-read-again.ts

   Code map:
     Create    create.ts#create CreatePipe; recorded at once (reportCreatedResource,
               create.ts#create), so a live pipe is never unrecorded
     Settle    create.ts#waitForSettled; settle.ts#waitForSettled a *_FAILED read
               throws, settle.ts#waitForSettled marks the role-permission reason
     Retire    create.ts#retireFailedCreate: DeletePipe (create.ts#retireFailedCreate),
               then the gone wait (create.ts#retireFailedCreate); `gone` only on a NotFound
               read (create.ts#retireFailedCreate)
     Recreate  create.ts#create only when the reason is the role-permission one,
               the budget is left, and the pipe was confirmed gone
               (RecreateBudget = PIPE_ROLE_PROPAGATION_RECREATES); a latched
               Ctrl-C or an expired resource deadline ends the loop there
               instead (not modelled: both surface a failure the user caused
               or set, never a propagation one)

     Throttled a status read of the settle gets no answer (go-to-k/cdkd#9884).
               status-read-again.ts#waitReads, or the catch of
               pipes/settle.ts#waitForSettled, reads again (RereadsThrottled) until
               the wait's own limit, ReadLimit reads here; FALSE is the waits of
               main before #9884, where the first one ended the create and left
               the accepted resource behind.  Stands for every provider wait
               after an accepted create or update, not the pipe's alone.

   AWS traits (per run):
     pc       ticks left before the grant has propagated (0..Bound)
     genuine  the role never gets the permission: the same StateReason as a
              propagation failure, so cdkd cannot tell the two apart
     A delete is asynchronous: the pipe is DELETING one tick (measured 0.9 s
     for a CREATE_FAILED pipe, about 10 s for a RUNNING one) before a read
     answers NotFound.  The cleanup's gone wait (60 s cap) always outlasts it,
     so the cap is not modelled.
     The name is free once a read answers NotFound: a CreatePipe sent right
     after the first NotFound was accepted with no ConflictException in 5 of 5
     measured runs (3 CREATE_FAILED, 2 RUNNING pipes, us-east-1, 2026-12-04).
     NoCreateOverHeldName rests on that measurement; until NotFound the
     name answers "already exists", which the model never reaches.

   Since go-to-k/cdkd#7652 the DAG also orders a pipe after the policies on
   its role (src/analyzer/dag-builder.ts), so an in-template grant is never
   written after the create.  This model covers what remains: a grant from
   outside the template, or one still propagating after its write.

   Time: one Tick is at least one re-create cycle's delete wait, so each
   re-create consumes at least one tick of propagation.  A Tick may also
   fire anywhere else (env). *)
EXTENDS Naturals

CONSTANTS Bound, RecreateBudget, ReadLimit, RereadsThrottled

VARIABLES aws, tm, pc, genuine, recorded, recreates, phase, result, throttled

vars == <<aws, tm, pc, genuine, recorded, recreates, phase, result, throttled>>

Init ==
  /\ aws = "none" /\ tm = 0
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN
  /\ recorded = FALSE /\ recreates = 0
  /\ phase = "create" /\ result = "none" /\ throttled = 0

Tick ==
  /\ (pc > 0 \/ tm > 0)
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ tm' = IF tm > 0 THEN tm - 1 ELSE 0
  /\ aws' = IF tm = 1 /\ aws = "deleting" THEN "none" ELSE aws
  /\ UNCHANGED <<genuine, recorded, recreates, phase, result, throttled>>

\* The call is accepted only over a free name (a held one is ConflictException,
\* which NoCreateOverHeldName rules out reaching).
Create ==
  /\ phase = "create"
  /\ aws' = "creating" /\ recorded' = TRUE /\ phase' = "settle" /\ throttled' = 0
  /\ UNCHANGED <<tm, pc, genuine, recreates, result>>

\* AWS's create-time check: fails while the grant is missing; once it has
\* propagated (and it is not genuine) the pipe runs.  While pc > 0 the check
\* may still pass (it ran after the grant reached it).
AwsCheck ==
  /\ aws = "creating"
  /\ aws' \in IF genuine THEN {"failed"}
              ELSE IF pc > 0 THEN {"failed", "active"} ELSE {"active"}
  /\ UNCHANGED <<tm, pc, genuine, recorded, recreates, phase, result, throttled>>

SettleOk ==
  /\ phase = "settle" /\ aws = "active"
  /\ phase' = "done" /\ result' = "ok"
  /\ UNCHANGED <<aws, tm, pc, genuine, recorded, recreates, throttled>>

\* The read says nothing about the resource, whatever its state.
Throttled ==
  /\ phase = "settle" /\ throttled < ReadLimit
  /\ throttled' = throttled + 1
  /\ IF RereadsThrottled /\ throttled' < ReadLimit
       THEN UNCHANGED <<phase, result>>
       ELSE phase' = "done" /\ result' = "unread"
  /\ UNCHANGED <<aws, tm, pc, genuine, recorded, recreates>>

\* A CREATE_FAILED read: delete it; re-create only if the budget is left.
SettleFailed ==
  /\ phase = "settle" /\ aws = "failed"
  /\ aws' = "deleting" /\ tm' = 1
  /\ phase' = IF recreates < RecreateBudget THEN "retire-recreate" ELSE "retire-fail"
  /\ UNCHANGED <<pc, genuine, recorded, recreates, result, throttled>>

GoneRead ==
  /\ phase \in {"retire-recreate", "retire-fail"} /\ aws = "none"
  /\ recorded' = FALSE
  /\ IF phase = "retire-recreate"
       THEN phase' = "create" /\ recreates' = recreates + 1 /\ UNCHANGED result
       ELSE phase' = "done" /\ result' = "fail" /\ UNCHANGED recreates
  /\ UNCHANGED <<aws, tm, pc, genuine, throttled>>

Next == Tick \/ Create \/ AwsCheck \/ SettleOk \/ SettleFailed \/ GoneRead \/ Throttled

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in {"none", "creating", "active", "failed", "deleting"}
  /\ phase \in {"create", "settle", "retire-recreate", "retire-fail", "done"}
  /\ result \in {"none", "ok", "fail", "unread"}
  /\ throttled \in 0..ReadLimit
  /\ recreates \in 0..RecreateBudget

\* A failure that propagation alone caused is never surfaced.
NoPropagationFailureSurfaced == result = "fail" => genuine
\* Unanswered reads alone end the create only at the wait's own limit.
NoThrottleFailsCreate == result = "unread" => throttled = ReadLimit
\* The next CreatePipe goes out only once the old pipe is confirmed gone.
NoCreateOverHeldName == phase = "create" => aws = "none"
\* A pipe in AWS is always recorded (destroy / rollback can reach it).
NoUnrecordedPipe == aws # "none" => recorded
\* A surfaced failure leaves no pipe behind.
FailLeavesNothing == result = "fail" => aws = "none"
=============================================================================
