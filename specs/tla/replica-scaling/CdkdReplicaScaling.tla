------------------------ MODULE CdkdReplicaScaling ------------------------
(* #8889, #8894. A replicated DynamoDB table: when a new index's read in
   another region is sent, and what a scaling target AWS would not remove
   leaves behind.

   Cited files:
     src/provisioning/providers/dynamodb-globaltable/update-replicas.ts
     src/provisioning/providers/dynamodb-globaltable/scaling-leftovers.ts

   Code map:
   - ReplicaPhase: update-replicas.ts#updatePhaseReplicas, which runs before
     the index phase. HoldBack leaves out the reads of an index AWS does not
     have yet. DynamoDB fails a read sent for such an index.
   - CreateIndex: the index phase. Every region has the index afterwards.
   - LateReads: update-replicas.ts#sendNewIndexReads.
   - Remove: one update drops a target from the template. AWS removes it or
     refuses, and the update succeeds either way. With RecordRefusal
     scaling-leftovers.ts#applyRegionalTarget names it in the record.
   - NextUpdate: scaling-leftovers.ts#retryLeftTargets removes what the
     record names. The template no longer declares it, so nothing else can.
     AWS refuses at most Refusals times.
   Not modeled: the listing of a removed replica's targets, whose failure is
   recorded the same way; an update that fails after a refusal, which hands
   over the same names (update.ts#update). *)
EXTENDS Naturals
CONSTANTS HoldBack, RecordRefusal, Refusals
VARIABLES phase, index, read, failed, target, named, refusals
indexVars == <<phase, index, read, failed>>
targetVars == <<target, named, refusals>>

IndexInit == phase = "replicas" /\ index = FALSE /\ read = "unsent" /\ failed = FALSE
ReplicaPhase == /\ phase = "replicas" /\ phase' = "indexes"
                /\ IF HoldBack /\ ~index
                   THEN UNCHANGED <<read, failed>>
                   ELSE read' = "sent" /\ failed' = ~index
                /\ UNCHANGED index
CreateIndex == /\ phase = "indexes" /\ ~failed
               /\ index' = TRUE /\ phase' = "late" /\ UNCHANGED <<read, failed>>
LateReads == /\ phase = "late" /\ phase' = "done"
             /\ read' = "sent" /\ UNCHANGED <<index, failed>>
IndexNext == ReplicaPhase \/ CreateIndex \/ LateReads
             \/ ((phase = "done" \/ failed) /\ UNCHANGED indexVars)
IndexSpec == /\ IndexInit /\ target = "idle" /\ named = FALSE /\ refusals = 0
             /\ [][IndexNext /\ UNCHANGED targetVars]_<<indexVars, targetVars>>
ReadAfterIndex == ~failed /\ (phase = "done" => read = "sent")

TargetInit == target = "declared" /\ named = FALSE /\ refusals = 0
Attempt == \/ target' = "gone" /\ named' = FALSE /\ UNCHANGED refusals
           \/ /\ refusals < Refusals /\ refusals' = refusals + 1
              /\ target' = "left" /\ named' = RecordRefusal
Remove == target = "declared" /\ Attempt
NextUpdate == target = "left" /\ named /\ Attempt
TargetNext == Remove \/ NextUpdate
              \/ (target # "declared" /\ ~named /\ UNCHANGED targetVars)
TargetSpec == /\ TargetInit /\ phase = "idle" /\ index = FALSE /\ read = "idle" /\ failed = FALSE
              /\ [][TargetNext /\ UNCHANGED indexVars]_<<indexVars, targetVars>>
\* A target nobody declares is either gone or known to the next update.
NoForgottenTarget == target = "left" => named
=============================================================================
