-------------------------- MODULE CdkdEcsProtection --------------------------
(* go-to-k/cdkd#9123. An ECS capacity provider with managed termination
   protection protects the instances of its Auto Scaling group from scale in,
   and turns the protection off once an instance is idle and the group is
   scaled in. The group's delete waits for its instances, and an instance that
   is protected never leaves. cdkd deletes the provider before the group (the
   provider references it), so nobody is left to turn the protection off.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/asg/delete.ts
     src/provisioning/providers/asg/ecs-managed-protection.ts

   Code map:
     DeleteProvider  the provider's own delete, before the group's.
     DeleteGroup     `scaleInThenDelete`: every instance idle and protected by
                     ECS (`readEcsProtection`, asked again after
                     the scale to 0: Fix) has its protection turned
                     off (`releaseScaleInProtection`) and terminates; an
                     unprotected one terminates; anything else is refused.
     StartTask       a task placed on the instance with the EC2 launch type.
     StopTask        the task has stopped; `task` stays TRUE while it is still
                     stopping, which cdkd waits for.

   `owner = "user"` stands for a protection in a group whose provider does not
   manage it; inside a managed group AWS does not tell the two apart.

   Not modelled: ECS's own release, which needs the provider that is gone by
   then, a task placed between the last ECS read and the release, and a task
   marked to stop whose agent is disconnected: cdkd gives up on it after a
   bounded wait.

   AWS traits (measured on #9123, us-east-1): a deleted provider is still
   described, with its group and `ManagedTerminationProtection`, and a
   container instance still names it.

   OwnerCheck = FALSE releases every idle instance, whoever protected it.
   TaskCheck = FALSE releases a busy one. Fix = FALSE is main before #9123. *)
EXTENDS Naturals

CONSTANTS Fix, OwnerCheck, TaskCheck

VARIABLES provider, group, owner, task, stuck, killed, stripped
vars == <<provider, group, owner, task, stuck, killed, stripped>>

Init ==
  /\ provider = TRUE
  /\ group = "live"
  /\ owner \in {"none", "ecs", "user"}
  /\ task \in BOOLEAN
  /\ stuck = FALSE
  /\ killed = FALSE
  /\ stripped = FALSE

DeleteProvider ==
  /\ provider
  /\ provider' = FALSE
  /\ UNCHANGED <<group, owner, task, stuck, killed, stripped>>

StartTask ==
  /\ group = "live" /\ ~task
  /\ task' = TRUE
  /\ UNCHANGED <<provider, group, owner, stuck, killed, stripped>>

StopTask ==
  /\ group = "live" /\ task
  /\ task' = FALSE
  /\ UNCHANGED <<provider, group, owner, stuck, killed, stripped>>

Releases ==
  /\ Fix
  /\ owner = "ecs" \/ (~OwnerCheck /\ owner = "user")
  /\ ~task \/ ~TaskCheck

DeleteGroup ==
  /\ ~provider /\ group = "live"
  /\ IF owner = "none" \/ Releases
       THEN /\ group' = "gone"
            /\ killed' = (owner # "none" /\ task)
            /\ stripped' = (owner = "user")
            /\ UNCHANGED <<provider, owner, task, stuck>>
       ELSE \* A refusal is stuck when no stopped task and no user can clear it.
            /\ stuck' = (owner = "ecs" /\ ~task)
            /\ UNCHANGED <<provider, group, owner, task, killed, stripped>>

Next == DeleteProvider \/ StartTask \/ StopTask \/ DeleteGroup

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ provider \in BOOLEAN
  /\ group \in {"live", "gone"}
  /\ owner \in {"none", "ecs", "user"}
  /\ task \in BOOLEAN
  /\ stuck \in BOOLEAN
  /\ killed \in BOOLEAN
  /\ stripped \in BOOLEAN

\* A group that only ECS's protection of an idle instance holds is deleted.
NoStuckGroup == ~stuck

\* A protected instance is never terminated under a task.
NoKilledTask == ~killed

\* A protection somebody else set is never turned off.
NoStrippedProtection == ~stripped
===========================================================================
