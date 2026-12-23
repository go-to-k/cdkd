--------------------- MODULE CdkdGlobalTableCapacity ----------------------
(* #8340. A provisioned table's new write target excludes its current
   capacity. A paired read must use the value seen after the adjustment.

   Cited files:
     src/provisioning/providers/dynamodb-globaltable/autoscaling.ts
     src/provisioning/providers/dynamodb-globaltable/update-table.ts
     src/provisioning/providers/dynamodb-globaltable/replica-ops.ts
     src/provisioning/providers/dynamodb-globaltable/replica-protection.ts
     src/provisioning/providers/dynamodb-globaltable/update-replicas.ts
     src/provisioning/providers/dynamodb-globaltable/read.ts
     src/provisioning/providers/dynamodb-globaltable/replica-index-capacity.ts
     src/provisioning/providers/dynamodb-globaltable/gsi-diff.ts
     src/provisioning/providers/dynamodb-table/waits.ts

   Code map:
   - Register: update-table.ts#updatePhaseTable, autoscaling.ts#applyAutoScalingDiff. Successful
     registration only. No other writers and no change of billing mode.
   - Adjust, Activate, SettlePeer: asynchronous service steps. Even ACTIVE can still
     report the old write capacity immediately after Register.
   - Observe: update-table.ts#updatePhaseTable and replica-ops.ts#waitForGlobalTableSettled. Wait for ACTIVE,
     settled replicas and a value in range. Old and new stand for either direction.
   - Read: update-table.ts#updatePhaseTable pairs the observed write with the new read
     on a local table (including dropping the last other replica); a table
     staying replicated sends a read override without a write value.
   - NextUpdate: the next operation, e.g. adding/removing a replica after
     the read settles. Without a read, registration can precede it directly.
     We check only interference from this write adjustment. *)
CONSTANT WaitForCapacity
VARIABLES busyPeer, kind, phase, capacity, observed, failed, pending, captured
vars == <<busyPeer, kind, phase, capacity, observed, failed>>

Init == /\ busyPeer = FALSE
        /\ kind \in {"pair", "override", "noRead"}
        /\ phase = "start"
        /\ capacity = "old"
        /\ observed = "old"
        /\ failed = FALSE

Register == /\ phase = "start"
            /\ phase' = "registered"
            /\ UNCHANGED <<busyPeer, kind, capacity, observed, failed>>

Adjust == /\ phase # "start" /\ capacity = "old"
          /\ capacity' = "updating"
          /\ busyPeer' \in BOOLEAN
          /\ UNCHANGED <<kind, phase, observed, failed>>

SettlePeer == /\ busyPeer
              /\ busyPeer' = FALSE
              /\ UNCHANGED <<kind, phase, capacity, observed, failed>>

Activate == /\ capacity = "updating"
            /\ capacity' = "new"
            /\ UNCHANGED <<busyPeer, kind, phase, observed, failed>>

Observe == /\ phase = "registered"
           /\ (~WaitForCapacity \/ (capacity = "new" /\ ~busyPeer))
           /\ observed' = IF WaitForCapacity THEN capacity ELSE observed
           /\ phase' = IF kind = "noRead" THEN "next" ELSE "read"
           /\ UNCHANGED <<busyPeer, kind, capacity, failed>>

Read == /\ phase = "read"
        /\ failed' = (busyPeer \/ capacity # "new" \/ (kind = "pair" /\ observed # "new"))
        /\ phase' = "next"
        /\ UNCHANGED <<busyPeer, kind, capacity, observed>>

NextUpdate == /\ phase = "next"
              /\ failed' = (failed \/ busyPeer \/ capacity # "new")
              /\ phase' = "done"
              /\ UNCHANGED <<busyPeer, kind, capacity, observed>>

Next == Register \/ Adjust \/ SettlePeer \/ Activate \/ Observe \/ Read \/ NextUpdate
        \/ (phase = "done" /\ UNCHANGED vars)
\* The two configs exercise independent waits. Freeze the unused state.
Spec == /\ Init /\ pending = {} /\ captured = "idle"
        /\ [][Next /\ UNCHANGED <<pending, captured>>]_<<vars, pending, captured>>

CapacityOrder == ~failed

(* #8348. The source and the new region already report ACTIVE. The
   regional DescribeTable used for the drift baseline can still show the
   source's fixed table or index read until each override propagates.
   replica-protection.ts (addReplica) and update-replicas.ts send the
   overrides. gsi-diff.ts (fixedReplicaReads) excludes auto scaling seeds.
   replica-ops.ts (hasReplicaReads) guards the return before
   read.ts and replica-index-capacity.ts sample the regional values.
   No outside writers or subsequent regression of a settled read. *)
replicaVars == <<pending, captured>>
ReplicaInit == /\ pending \in SUBSET {"table", "index"}
               /\ captured = {"waiting"}
Propagate == /\ pending # {}
             /\ \E key \in pending: pending' = pending \ {key}
             /\ UNCHANGED captured
Capture == /\ captured = {"waiting"}
           /\ (~WaitForCapacity \/ pending = {})
           /\ captured' = pending
           /\ UNCHANGED pending
ReplicaNext == Propagate \/ Capture \/ (captured # {"waiting"} /\ UNCHANGED replicaVars)
ReplicaSpec == /\ ReplicaInit /\ kind = "idle" /\ phase = "idle"
               /\ capacity = "idle" /\ observed = "idle" /\ failed = FALSE /\ busyPeer = FALSE
               /\ [][ReplicaNext /\ UNCHANGED vars]_<<replicaVars, vars>>
ReplicaBaseline == captured = {"waiting"} \/ captured = {}

(* #9051. A table class change moves the table and its indexes to UPDATING.
   Measured: they settle in any order, and AWS refuses an UpdateTable while
   an index is UPDATING although the table reads ACTIVE. replica-ops.ts
   (waitForGlobalTableSettled) and dynamodb-table/waits.ts
   (waitForTableActiveAfterUpdate) guard the next send. busyPeer is the
   table's own UPDATING, pending the indexes still UPDATING.
   Not modelled: an index that outlasts the wait (the send goes ahead), an
   index being built, and auto scaling moving an index after the wait. *)
IndexInit == /\ busyPeer = TRUE
             /\ pending = {"gs1", "gs2"}
             /\ captured = {"waiting"}
SettleTable == /\ busyPeer
               /\ busyPeer' = FALSE
               /\ UNCHANGED replicaVars
SettleIndex == Propagate /\ UNCHANGED busyPeer
SendNext == /\ captured = {"waiting"}
            /\ ~busyPeer
            /\ (~WaitForCapacity \/ pending = {})
            /\ captured' = pending
            /\ UNCHANGED <<busyPeer, pending>>
IndexNext == SettleTable \/ SettleIndex \/ SendNext
             \/ (captured # {"waiting"} /\ UNCHANGED <<busyPeer, pending, captured>>)
IndexSpec == /\ IndexInit /\ kind = "idle" /\ phase = "idle"
             /\ capacity = "idle" /\ observed = "idle" /\ failed = FALSE
             /\ [][IndexNext /\ UNCHANGED <<kind, phase, capacity, observed, failed>>]_<<replicaVars, vars>>
NextSendAccepted == captured = {"waiting"} \/ captured = {}
=============================================================================
