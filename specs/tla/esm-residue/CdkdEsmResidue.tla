-------------------------- MODULE CdkdEsmResidue --------------------------
(* `cdkd destroy` of a Lambda event source mapping placed in a VPC, its
   function's execution role, and the security group the mapping's network
   interface sits in (go-to-k/cdkd#7934).

   Lambda creates the interface under the execution role (RequesterId
   `<role id>:eni-provisioning-session`, a hash Description) and removes it
   after the mapping is deleted, but only while the role exists.  Measured,
   us-west-2, 2026-12-09:
     - self-managed Kafka: the mapping read `Deleting` 118-158 s; the
       interface went `available` shortly before the mapping was gone and,
       with the role kept, was gone with it; with the role deleted 4 s after
       the call it stayed `available` 16+ minutes (stranded).
     - MSK (`late`): the mapping was gone in 13-25 s, the interface stayed
       `in-use` about 3.5 minutes longer, then went `available`; with the role
       kept Lambda deleted it 16 s later, with the role gone it stayed.
   A stranded interface refuses the security group's delete
   (DependencyViolation) for good.

   go-to-k/cdkd#7936: in a group the stack does not own (an MSK cluster's)
   nothing cleans it.  Fixed: the role's delete waits, before it strips the
   role, until no interface Lambda's provisioning session made under the role
   is left (RoleWaitsEni).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/lambda-eventsource/delete.ts
     src/provisioning/esm-role-interface-wait.ts
     src/provisioning/providers/iam-role/delete.ts
     src/analyzer/implicit-delete-deps.ts
     src/provisioning/providers/ec2/lambda-eni-cleanup.ts
     src/provisioning/providers/ec2/security-group.ts

   Code map:
     DelEsm   delete.ts:206 noteMappingDeleteForRoles (registers the mapping
              in its region, esm-role-interface-wait.ts:74), then
              delete.ts:208 deleteWhenSettled (DeleteEventSourceMapping,
              delete.ts:94), then (WaitGone)
              delete.ts:220 waitForGoneAfterDelete until GetEventSourceMapping answers
              not-found.  Its cap (15 min) outlasts every measured window,
              so the cap (shared with the settle wait under an explicit
              --resource-timeout, goneWaitBudgetMs) is not modelled; past it
              the wait warns and returns
              (the WaitGone = FALSE behaviour).
     DelRole  the role (and the function) depend on nothing the mapping
              needs once it returned: the DAG runs them right after it.  A
              role with no recorded edge to the mapping (an old copy a
              replacement superseded) is still ordered after it by the type
              pair in src/analyzer/implicit-delete-deps.ts:90 (Role after
              EventSourceMapping), so DelRole follows DelEsm in every pass.  The
              security group too; the order between the two is either.
              With RoleWaitsEni, iam-role/delete.ts:187 waitForRoleMappingEnis
              (esm-role-interface-wait.ts:260) first lists, in every region a mapping
              delete was recorded in, the interfaces whose
              RequesterId is `<role id>:eni-provisioning-session` until none is
              left, before the role is stripped (Lambda deletes them with the
              role's policies).  Its cap (10 min, esm-role-interface-wait.ts:129;
              half an explicit --resource-timeout if shorter) outlasts the measured MSK
              release (~3.5 min), so it is not modelled, as WaitGone's is not;
              past it the role's delete warns and goes on (RoleWaitsEni = FALSE
              behaviour); a Ctrl-C throws, the role kept.
     DelSg    security-group.ts:494 on "dependent object",
              cleanupSecurityGroupLambdaEnis -> lambda-eni-cleanup.ts:82
              (CleanStranded: also an `available`, unattached interface made
              by Lambda's provisioning session, lambda-eni-cleanup.ts:38),
              then sleep and retry, SgBudget attempts (security-group.ts:451,
              10 on main; 6 here covers 2 * Bound ticks of AWS windows).
              Assumed: that budget (~225 s of sleeps on main) outlasts the MSK
              late release (~210 s measured), a thin margin; an in-stack MSK
              cluster's group is deleted only after the cluster, minutes
              later, so it is not reached in practice.
              The subnet's delete runs the same cleanup
              (subnet-attributes.ts cleanupSubnetLambdaEnis); one group
              stands for both.
     foreign  the interface sits in a security group the stack does not own
              (an MSK cluster's, a broker's): no DelSg; what is left there is
              the user's.

   Time: one Tick is one retry sleep of the security group's delete, or an
   environment step; every AWS window is Bound ticks. *)
EXTENDS Naturals

CONSTANTS Bound, SgBudget, WaitGone, CleanStranded, RoleWaitsEni

VARIABLES esm, etm, role, eni, ltm, late, foreign, sg, order, pc, tries, result

vars == <<esm, etm, role, eni, ltm, late, foreign, sg, order, pc, tries, result>>

Init ==
  /\ esm = "active" /\ etm = 0
  /\ role = "live"
  /\ eni = "in-use" /\ ltm = 0
  /\ late \in BOOLEAN
  /\ foreign \in BOOLEAN
  /\ sg = IF foreign THEN "none" ELSE "live"
  /\ order \in {"roleFirst", "sgFirst"}
  /\ pc = "esm" /\ tries = 0 /\ result = "none"

\* Lambda's side of the interface once the mapping is gone: removed while the
\* role exists, left `available` (stranded) once it does not.
Released == IF role = "live" THEN "none" ELSE "available"

\* AWS advances one tick.  A mapping that finishes deleting takes its
\* interface with it (Kafka) or starts the late release (MSK).
Tick ==
  /\ (etm > 0 \/ ltm > 0 \/ (eni = "available" /\ role = "live"))
  /\ etm' = IF etm > 0 THEN etm - 1 ELSE 0
  /\ esm' = IF etm = 1 /\ esm = "deleting" THEN "none" ELSE esm
  /\ ltm' = IF etm = 1 /\ esm = "deleting" /\ late THEN Bound
            ELSE IF ltm > 0 THEN ltm - 1 ELSE 0
  /\ eni' = IF etm = 1 /\ esm = "deleting" /\ ~late /\ eni = "in-use" THEN Released
            ELSE IF ltm = 1 /\ eni = "in-use" THEN Released
            ELSE IF eni = "available" /\ role = "live" THEN "none"
            ELSE eni
  /\ UNCHANGED <<role, late, foreign, sg, order, pc, tries, result>>

DelEsm ==
  /\ pc = "esm"
  /\ esm' = "deleting" /\ etm' = Bound
  /\ pc' = IF WaitGone THEN "waitEsm" ELSE "rest"
  /\ UNCHANGED <<role, eni, ltm, late, foreign, sg, order, tries, result>>

\* waitForGoneAfterDelete returns on the not-found read.
WaitEsm ==
  /\ pc = "waitEsm" /\ esm = "none"
  /\ pc' = "rest"
  /\ UNCHANGED <<esm, etm, role, eni, ltm, late, foreign, sg, order, tries, result>>

RoleNext == order = "roleFirst" \/ sg # "live"

DelRole ==
  /\ pc = "rest" /\ role = "live" /\ RoleNext
  /\ (RoleWaitsEni => eni = "none")
  /\ role' = "none"
  /\ UNCHANGED <<esm, etm, eni, ltm, late, foreign, sg, order, pc, tries, result>>

\* One attempt of the security group's delete: the cleanup runs first (it is
\* what the retry loop does between attempts), then DeleteSecurityGroup.
DelSg ==
  /\ pc = "rest" /\ sg = "live" /\ (order = "sgFirst" \/ role = "none")
  /\ LET cleaned == IF CleanStranded /\ eni = "available" THEN "none" ELSE eni IN
     IF cleaned = "none"
       THEN /\ eni' = cleaned /\ sg' = "none" /\ tries' = 0
            /\ UNCHANGED <<esm, etm, ltm, result>>
       ELSE IF tries + 1 < SgBudget
         THEN \* DependencyViolation: sleep one tick and retry
              /\ tries' = tries + 1
              /\ etm' = IF etm > 0 THEN etm - 1 ELSE 0
              /\ esm' = IF etm = 1 /\ esm = "deleting" THEN "none" ELSE esm
              /\ ltm' = IF etm = 1 /\ esm = "deleting" /\ late THEN Bound
                        ELSE IF ltm > 0 THEN ltm - 1 ELSE 0
              /\ eni' = IF etm = 1 /\ esm = "deleting" /\ ~late /\ eni = "in-use" THEN Released
                        ELSE IF ltm = 1 /\ eni = "in-use" THEN Released
                        ELSE IF eni = "available" /\ role = "live" THEN "none"
                        ELSE eni
              /\ UNCHANGED <<sg, result>>
         ELSE /\ result' = "fail" /\ sg' = "failed"
              /\ UNCHANGED <<esm, etm, eni, ltm, tries>>
  /\ UNCHANGED <<role, late, foreign, order, pc>>

Finish ==
  /\ pc = "rest" /\ role = "none" /\ sg \in {"none", "failed"}
  /\ pc' = "done" /\ result' = IF result = "none" THEN "ok" ELSE result
  /\ UNCHANGED <<esm, etm, role, eni, ltm, late, foreign, sg, order, tries>>

\* The command has ended; AWS may still tick (Tick stays enabled).
Done == pc = "done" /\ UNCHANGED vars

Next == Tick \/ DelEsm \/ WaitEsm \/ DelRole \/ DelSg \/ Finish \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ esm \in {"active", "deleting", "none"}
  /\ role \in {"live", "none"}
  /\ eni \in {"in-use", "available", "none"}
  /\ sg \in {"live", "none", "failed"}
  /\ pc \in {"esm", "waitEsm", "rest", "done"}
  /\ result \in {"none", "ok", "fail"}
  /\ tries \in 0..SgBudget

\* The stack's security group is never refused for good by the mapping's
\* interface: destroy does not fail on it (the #7934 symptom).
NoSgFailure == result # "fail"
\* No interface Lambda can never remove (role gone, still there) is left in
\* the stack's own security group, nor, for a mapping whose interface goes
\* with it (~late), anywhere.  #7934's fixes alone: a late interface in a
\* FOREIGN group could still outlive the role (E-late-foreign-prefix).
NoStrandedEni ==
  (pc = "done" /\ (~foreign \/ ~late) /\ ltm = 0 /\ esm = "none")
    => ~(eni = "available" /\ role = "none")
\* The same with no exception (go-to-k/cdkd#7936): holds once the role's
\* delete waits for the interfaces (E); violated without that wait, even with
\* #7934's two fixes (E-late-foreign-prefix, BUG_CONFIGS).
NoStrandedEniAnywhere ==
  (pc = "done" /\ ltm = 0 /\ esm = "none") => ~(eni = "available" /\ role = "none")
=============================================================================
