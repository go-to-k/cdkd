------------------------------ MODULE CdkdEcsDrain ------------------------------
(* go-to-k/cdkd#9128. A deleted ECS service stays DRAINING until the agent on
   its instance reports the task stopped. The agent needs the subnet's route
   (and the instance role's policies) for that. The Auto Scaling group behind
   the service's capacity provider is deleted after the service, so nothing
   else ends the instance.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/analyzer/implicit-delete-deps.ts
     src/analyzer/ecs-service-runtime-edges.ts

   Code map:
     DeleteService  the service's delete; cdkd waits for INACTIVE.
     DeletePath     the delete of a route, a gateway or a role policy. Ordered:
                    ecs-service-runtime-edges.ts#ecsServiceRuntimeEdges, a kind
                    of implicit-delete-deps.ts#IMPLICIT_DELETE_EDGE_KINDS, which
                    holds it until the service is gone.
     AgentReports   the agent, still connected, reports the task stopped.
     DeleteGroup    the group's delete, after the service's.

   AWS trait (measured on #9128, us-east-1): once the route is gone the agent
   reads `agentConnected: false` and the service never leaves DRAINING.

   Ordered = FALSE is main before #9128. *)
CONSTANT Ordered

VARIABLES service, path, group
vars == <<service, path, group>>

Init == service = "active" /\ path = "live" /\ group = "live"

DeleteService ==
  /\ service = "active"
  /\ service' = "draining"
  /\ UNCHANGED <<path, group>>

DeletePath ==
  /\ path = "live"
  /\ Ordered => service = "gone"
  /\ path' = "gone"
  /\ UNCHANGED <<service, group>>

AgentReports ==
  /\ service = "draining" /\ path = "live"
  /\ service' = "gone"
  /\ UNCHANGED <<path, group>>

DeleteGroup ==
  /\ service = "gone" /\ group = "live"
  /\ group' = "gone"
  /\ UNCHANGED <<service, path>>

Next == DeleteService \/ DeletePath \/ AgentReports \/ DeleteGroup

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ service \in {"active", "draining", "gone"}
  /\ path \in {"live", "gone"}
  /\ group \in {"live", "gone"}

\* A draining service can always still report its last task.
NoStuckDrain == ~(service = "draining" /\ path = "gone")
=============================================================================
