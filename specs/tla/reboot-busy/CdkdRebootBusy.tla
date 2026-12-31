------------------------- MODULE CdkdRebootBusy --------------------------
(* #9866. An update of an RDS instance ends with a reboot when its parameter
   group is pending-reboot. After the modify, RDS works on for a while. Part
   of that work shows in the status or the pending values, and part does not
   (Performance Insights, monitoring): the instance then reads available with
   nothing pending, and RDS still refuses the reboot. A refused reboot has no
   effect. An update and, when it is reverted, a second one run in sequence,
   each leaving the group pending-reboot.

   Cited files:
     src/provisioning/providers/rds/waits.ts
     src/provisioning/providers/db-instance-modify-retry.ts

   Settle and Reboot: rds/waits.ts#rebootForPendingParameterGroup.
   The refusals that are waited out: rds/waits.ts#isRebootWhileBusyRefusal.
   The wait between two sends: db-instance-modify-retry.ts#modifyDbInstanceWhenAvailable.
   Each tick abstracts one wait. Bound is a sample of the spells the 30
   minute budget covers, not an AWS guarantee. A deadline, a refusal of
   another kind and a reboot whose answer was lost are covered by the
   provider tests. A Ctrl-C ends this wait only at a status read AWS did
   not answer, as with every other RDS wait of an update (#9884); that end
   is not modelled. *)
EXTENDS Naturals

CONSTANTS Bound, Budget
VARIABLES shown, hidden, retries, group, updates, status
vars == <<shown, hidden, retries, group, updates, status>>

Init == /\ shown = 0 /\ hidden = 0 /\ retries = 0
        /\ group = "in-sync" /\ updates = 0 /\ status = "modify"

Modify == /\ status = "modify"
          /\ shown' \in 0..Bound /\ hidden' \in 0..Bound
          /\ retries' = 0 /\ group' = "pending-reboot"
          /\ updates' = updates + 1 /\ status' = "settle"

(* cdkd reads the instance; it sees only the shown work. *)
Settle == /\ status = "settle"
          /\ IF shown > 0
                THEN shown' = shown - 1 /\ UNCHANGED status
                ELSE status' = "reboot" /\ UNCHANGED shown
          /\ UNCHANGED <<hidden, retries, group, updates>>

Reboot == /\ status = "reboot"
          /\ IF hidden = 0
                THEN /\ group' = "in-sync"
                     /\ status' = IF updates < 2 THEN "modify" ELSE "ok"
                     /\ UNCHANGED <<hidden, retries>>
                ELSE /\ UNCHANGED group
                     /\ IF retries < Budget
                           THEN /\ retries' = retries + 1
                                /\ hidden' = hidden - 1
                                /\ UNCHANGED status
                           ELSE /\ status' = "failed"
                                /\ UNCHANGED <<hidden, retries>>
          /\ UNCHANGED <<shown, updates>>

Next == Modify \/ Settle \/ Reboot
Spec == Init /\ [][Next \/ (status \in {"ok", "failed"} /\ UNCHANGED vars)]_vars
TypeOK == /\ shown \in 0..Bound /\ hidden \in 0..Bound /\ retries \in 0..Budget
          /\ group \in {"in-sync", "pending-reboot"} /\ updates \in 0..2
          /\ status \in {"modify", "settle", "reboot", "ok", "failed"}
RebootLands == /\ status # "failed"
               /\ (status \in {"ok", "modify"} => group = "in-sync")
=========================================================================
