------------------------- MODULE CdkdCcUpdateSettle -------------------------
(* A Cloud Control UPDATE whose handler applies the change and then fails
   `ResourceConflict` because the resource is still busy with that very change
   (go-to-k/cdkd#8748).  Measured on a SQL Server `AWS::RDS::DBInstance`
   (us-east-1): a patch removing `AdditionalStorageVolumes` deleted the volume,
   left the instance `backing-up`, and failed "Database instance is not in
   available state."; the same patch sent again once the instance read
   `available` succeeded.  CloudFormation completed the removal.  Before the
   fix cdkd surfaced the first verdict, and its rollback re-added the volume.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control-provider.ts
     src/provisioning/cloud-control/update-conflict-resend.ts

   Code map:
     Send     the UpdateResource of each attempt (`updateOnce`,
              cloud-control-provider.ts#updateOnce, runs `update()` once)
     Conflict the handler's FAILED ResourceConflict while the resource is busy
              (update-conflict-resend.ts#isUpdateResourceConflict)
     Resend   update-conflict-resend.ts#resendUpdateOnConflict, re-sent while resends < Budget
              (#CONFLICT_RESEND_DELAYS_MS), after #waitUnlessInterrupted; only on
              the deploy's update (#updateWithConflictResend; cloud-control-provider.ts#update enters)
     Success  the handler finds the change applied and the resource settled
     Not modelled: the 15 min window (CONFLICT_RESEND_WINDOW_MS), the resource
     deadline and Ctrl-C, which also end the re-sends (unit-pinned:
     cloud-control-update-conflict-resend-8748.test.ts).

   AWS traits (per run):
     pb  ticks the resource stays busy after the change was applied (0..Bound)
     The first send always applies the change.  A send while busy fails
     ResourceConflict; one after it settles succeeds (Cloud Control applies
     the same patch onto the model it reads, so the applied part is a no-op).

   ASSUMPTION (measured once, on one RDS instance): the resource settles
   within Bound ticks, and Bound <= Budget, one tick per re-send wait.  A
   resource busy for longer still surfaces its last ResourceConflict; the
   model does not prove the bound for other types. *)
EXTENDS Naturals

CONSTANTS Bound, Budget

VARIABLES applied, pb, phase, resends, result

vars == <<applied, pb, phase, resends, result>>

Init ==
  /\ applied = FALSE /\ pb \in 0..Bound
  /\ phase = "send" /\ resends = 0 /\ result = "none"

\* The handler applies the change; while the resource is busy it then fails.
Send ==
  /\ phase = "send"
  /\ applied' = TRUE
  /\ phase' = IF pb = 0 THEN "settled" ELSE "conflict"
  /\ UNCHANGED <<pb, resends, result>>

Success ==
  /\ phase = "settled"
  /\ phase' = "done" /\ result' = "ok"
  /\ UNCHANGED <<applied, pb, resends>>

Conflict ==
  /\ phase = "conflict"
  /\ IF resends < Budget
       THEN phase' = "delay" /\ resends' = resends + 1 /\ UNCHANGED result
       ELSE phase' = "done" /\ result' = "failed" /\ UNCHANGED resends
  /\ UNCHANGED <<applied, pb>>

\* The wait before the re-send: at least one tick of the busy state passes.
Delay ==
  /\ phase = "delay"
  /\ pb' = IF pb > 0 THEN pb - 1 ELSE 0
  /\ phase' = "send"
  /\ UNCHANGED <<applied, resends, result>>

Done == phase = "done" /\ UNCHANGED vars

Next == Send \/ Success \/ Conflict \/ Delay \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ applied \in BOOLEAN /\ pb \in 0..Bound
  /\ phase \in {"send", "settled", "conflict", "delay", "done"}
  /\ resends \in 0..Budget /\ result \in {"none", "ok", "failed"}

\* An update AWS applied and then settled is never reported failed (a failure
\* would hand the applied change to the rollback, which undoes it).
NoFailedAppliedUpdate == result # "failed"
\* A success means AWS holds the change.
OkMeansApplied == result = "ok" => applied
=============================================================================
