----------------------- MODULE CdkdDestroyHoldback -------------------------
(* go-to-k/cdkd#8756 (recurrence of #5670). `cdkd destroy` walks the stack's
   resources dependents first. A resource whose delete is retried by a later
   run may still need what it depends on for that retry: a failed delete
   (#5670), and a custom resource whose Delete handler answered FAILED or
   whose Delete request did not complete, which a re-run sends to the same
   handler again (its backing Lambda function, role and policy are among its
   dependencies). The hold follows cdkd's delete-order edges (recorded and
   implicit), which keeps at least what CloudFormation's DELETE_FAILED keeps.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/under-lock.ts
     src/provisioning/providers/custom-resource/delete.ts
     src/provisioning/providers/nested-stack/delete.ts

   Code map:
     Walk(r)       one resource's delete, dispatched once every resource
                   that depends on it has settled (the delete graph's order).
     blocked       the blockedBy map: a blocked resource is never sent a
                   delete and keeps its record (delete-resource.ts#deleteStackResource).
     Block         blockDependenciesOf over the blocking graph's transitive
                   dependencies (under-lock.ts#blockDependenciesOf), called from the failure
                   arms (delete-resource.ts#deleteStackResource) and, with HoldOnRetry,
                   from the skip arm when the outcome carries
                   retryNeedsDependencies (delete-resource.ts#deleteStackResource).
     outcome       what the provider answers, fixed per resource: deleted;
                   failed; a skip whose retry needs the dependencies (the
                   custom-resource handler arms, custom-resource/delete.ts#deleteImpl, and
                   its two NoEcho-mask arms on a stack destroy; a
                   nested stack row whose child kept one,
                   nested-stack/delete.ts#deleteImpl); a skip that blocks nothing (an
                   unaddressable record, a backing Lambda already gone).
                   A replaced old copy (supersededResources) is outside the
                   walk: it has no record to keep and holds nothing.

   Assumptions: the recorded dependencies are acyclic (deps[i] names lower
   indices only); every resource the walk reaches is sent at most one delete
   per run; an interrupt only stops the walk early, which keeps more, so it
   is left out.

   HoldOnRetry = FALSE is main before #8756: only a failure blocks. *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, HoldOnRetry

Res == 1..N
Outcomes == {"deleted", "failed", "skipRetry", "skipNoRetry"}
\* What a later run retries, and so needs the dependencies of.
Retried == {"failed", "skipRetry"}

VARIABLES deps, outcome, status, blocked
vars == <<deps, outcome, status, blocked>>

RECURSIVE Below(_, _)
Below(r, d) == d[r] \cup UNION {Below(x, d) : x \in d[r]}

TC(r) == Below(r, deps)

Init ==
  /\ deps \in [Res -> SUBSET Res]
  /\ \A r \in Res : \A x \in deps[r] : x < r
  /\ outcome \in [Res -> Outcomes]
  /\ status = [r \in Res |-> "pending"]
  /\ blocked = {}

\* r may go once every resource depending on it has settled.
Ready(r) ==
  /\ status[r] = "pending"
  /\ \A s \in Res : r \in deps[s] => status[s] # "pending"

Blocks(o) == o = "failed" \/ (HoldOnRetry /\ o = "skipRetry")

Walk(r) ==
  /\ Ready(r)
  /\ IF r \in blocked
       THEN /\ status' = [status EXCEPT ![r] = "blocked"]
            /\ UNCHANGED blocked
       ELSE /\ status' = [status EXCEPT ![r] = outcome[r]]
            /\ blocked' = IF Blocks(outcome[r]) THEN blocked \cup TC(r) ELSE blocked
  /\ UNCHANGED <<deps, outcome>>

Done ==
  /\ \A r \in Res : status[r] # "pending"
  /\ UNCHANGED vars

Next == (\E r \in Res : Walk(r)) \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Res -> Outcomes \cup {"pending", "blocked"}]
  /\ blocked \subseteq Res

\* A resource whose delete a later run retries never loses what it depends
\* on: none of its transitive dependencies is deleted in this run.
NoLostDependency ==
  \A r \in Res : status[r] \in Retried => \A d \in TC(r) : status[d] # "deleted"

\* Nothing is kept that no retry needs: a blocked resource is a transitive
\* dependency of one a later run retries.
NoOverHold ==
  \A d \in Res : status[d] = "blocked" =>
    \E r \in Res : status[r] \in Retried /\ d \in TC(r)
===========================================================================
