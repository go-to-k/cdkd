------------------------- MODULE CdkdEcsClusterTasks -------------------------
(* go-to-k/cdkd#10008. A failed create of an ECS service deletes the service and
   does not wait for its tasks. The rollback then deletes the cluster, which AWS
   refuses while a task of it has not stopped.

   Cited file (the tla-sync gate in .markgate.yml covers it):
     src/provisioning/providers/ecs/cluster-task-definition.ts

   Code map (deleteClusterAfterItsTasks):
     Delete   DeleteCluster. Refused over a task: with Waits, sent again while
              every task meant to run is one of a deleted service
              (everyTaskIsStopping); else the refusal is the answer.
     Stop     a task of the deleted service stops (AWS keeps it meant to run
              for minutes first).
     Start    somebody runs a task of their own in the cluster.

   Not modelled: the ten-minute limit, after which the refusal is the answer.
   Waits = FALSE is main before #10008. *)
CONSTANT Waits

VARIABLES service, foreign, cluster, answer
vars == <<service, foreign, cluster, answer>>

Init == service = "stopping" /\ foreign = FALSE /\ cluster = "live" /\ answer = "none"

Delete ==
  /\ answer = "none"
  /\ IF service = "stopped" /\ ~foreign
       THEN cluster' = "gone" /\ answer' = "deleted"
       ELSE /\ ~(Waits /\ ~foreign)
            /\ answer' = "refused"
            /\ UNCHANGED cluster
  /\ UNCHANGED <<service, foreign>>

Stop ==
  /\ service = "stopping" /\ service' = "stopped"
  /\ UNCHANGED <<foreign, cluster, answer>>

Start ==
  /\ cluster = "live" /\ ~foreign /\ foreign' = TRUE
  /\ UNCHANGED <<service, cluster, answer>>

Next == Delete \/ Stop \/ Start
Spec == Init /\ [][Next]_vars /\ WF_vars(Delete) /\ WF_vars(Stop)

TypeOK ==
  /\ service \in {"stopping", "stopped"} /\ foreign \in BOOLEAN
  /\ cluster \in {"live", "gone"} /\ answer \in {"none", "deleted", "refused"}

\* The cluster stays only for a task somebody else wants.
LeftOnlyForOthers == answer = "refused" => foreign
\* The wait ends on its own: the delete is always answered.
Answered == <>(answer # "none")
=============================================================================
