---------------------- MODULE CdkdManagedStackSettle ----------------------
(* A Cloud Control CREATE that reports SUCCESS while a CloudFormation stack
   the SERVICE owns behind the resource has not come up (go-to-k/cdkd#8173).
   Measured on `AWS::ElasticBeanstalk::Environment` (us-east-1, 2026-12-12):
   with an operations role lacking ec2:CreateTags, Elastic Beanstalk's
   `awseb-<EnvironmentId>-stack` ended CREATE_FAILED, the environment went
   Ready / health Grey, and the handler reported SUCCESS 65 s in.
   CloudFormation failed the same create (InvalidRequest) and terminated the
   environment.  In a healthy create the stack was CREATE_COMPLETE 60 s
   BEFORE the handler's SUCCESS; the model lets SUCCESS arrive at any time.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/create.ts
     src/provisioning/cloud-control/managed-stack-settle.ts
     src/provisioning/cloud-control/wait.ts

   Code map:
     Success   create.ts#confirmManagedStackAfterCreate, after the
               handler's SUCCESS and before the resource is returned.  The
               same call sits in wait.ts#resumeCreatedResource (the #3252
               resume of an earlier run's SUCCESS), which Elastic Beanstalk
               never reaches: a resume needs an AWS-minted identifier, and an
               environment's is the name the create sent
     Locate    managed-stack-settle.ts#confirmManagedStackAfterCreate the stack name; a read cdkd
               cannot make (AccessDenied, gone) is accepted with a warning,
               managed-stack-settle.ts#confirmManagedStackAfterCreate
     Read      managed-stack-settle.ts#confirmManagedStackAfterCreate no read once the resource
               deadline passed (accepted with a warning);
               managed-stack-settle.ts#confirmManagedStackAfterCreate settled accepts;
               managed-stack-settle.ts#confirmManagedStackAfterCreate failed throws a FAILED create
               carrying the identifier (#confirmManagedStackAfterCreate), whose catch,
               create.ts#cleanupFailedCreateRemnant, deletes the resource
     Wait      managed-stack-settle.ts#confirmManagedStackAfterCreate the bound (WaitBudget polls),
               one poll between reads; at the bound, or on a Ctrl-C
               (#confirmManagedStackAfterCreate), the create is accepted with a warning

   AWS traits (per run):
     pc        ticks the stack stays in progress (0..Bound)
     bad       the stack ends failed (e.g. a refused security group)
     readable  cdkd may read the stack (DescribeEnvironments / DescribeStacks)

   Confirm = FALSE is main before #8173: SUCCESS is recorded as created.

   Time: one poll between reads is at least one tick; a Tick may also fire
   anywhere else (env). *)
EXTENDS Naturals

CONSTANTS Bound, WaitBudget, Confirm

VARIABLES pc, bad, readable, stack, phase, waits, result, deleted, seen

vars == <<pc, bad, readable, stack, phase, waits, result, deleted, seen>>

Init ==
  /\ pc \in 0..Bound /\ bad \in BOOLEAN /\ readable \in BOOLEAN
  /\ stack = IF pc = 0 THEN (IF bad THEN "failed" ELSE "ok") ELSE "progress"
  /\ phase = "create" /\ waits = 0 /\ result = "none" /\ deleted = FALSE
  /\ seen = "none"

\* The stack makes progress; at the end of its run it settles for good.
Tick ==
  /\ pc > 0
  /\ pc' = pc - 1
  /\ stack' = IF pc = 1 THEN (IF bad THEN "failed" ELSE "ok") ELSE "progress"
  /\ UNCHANGED <<bad, readable, phase, waits, result, deleted, seen>>

\* The handler reports SUCCESS (at any point of the stack's run).
Success ==
  /\ phase = "create"
  /\ phase' = IF Confirm THEN "read" ELSE "done"
  /\ result' = IF Confirm THEN "none" ELSE "created"
  /\ UNCHANGED <<pc, bad, readable, stack, waits, deleted, seen>>

\* One read of the stack and its verdict.
Read ==
  /\ phase = "read"
  /\ seen' = IF readable THEN stack ELSE "unread"
  /\ IF ~readable
       THEN /\ phase' = "done" /\ result' = "warned" /\ UNCHANGED <<waits, deleted>>
       ELSE IF stack = "ok"
         THEN /\ phase' = "done" /\ result' = "created" /\ UNCHANGED <<waits, deleted>>
         ELSE IF stack = "failed"
           THEN /\ phase' = "done" /\ result' = "failed" /\ deleted' = TRUE
                /\ UNCHANGED waits
           ELSE IF waits < WaitBudget
             THEN /\ phase' = "wait" /\ waits' = waits + 1
                  /\ UNCHANGED <<result, deleted>>
             ELSE /\ phase' = "done" /\ result' = "warned"
                  /\ UNCHANGED <<waits, deleted>>
  /\ UNCHANGED <<pc, bad, readable, stack>>

\* The poll between reads: at least one tick passes.
Wait ==
  /\ phase = "wait"
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ stack' = IF pc = 1 THEN (IF bad THEN "failed" ELSE "ok") ELSE stack
  /\ phase' = "read"
  /\ UNCHANGED <<bad, readable, waits, result, deleted, seen>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Success \/ Read \/ Wait \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pc \in 0..Bound /\ bad \in BOOLEAN /\ readable \in BOOLEAN
  /\ stack \in {"progress", "ok", "failed"}
  /\ phase \in {"create", "read", "wait", "done"}
  /\ waits \in 0..WaitBudget
  /\ result \in {"none", "created", "failed", "warned"}
  /\ deleted \in BOOLEAN
  /\ seen \in {"none", "unread", "progress", "ok", "failed"}

\* A resource recorded as created never sits on a failed service stack
\* (CloudFormation fails that create).
NoFailedStackRecorded == result = "created" => stack # "failed"
\* cdkd deletes the resource only on a stack it READ as failed: an unread or
\* healthy stack is never torn down.
DeleteOnlyOnReadFailure == deleted => seen = "failed"
\* A healthy stack is never failed.
HealthyNeverFailed == (~bad) => result # "failed"
=============================================================================
