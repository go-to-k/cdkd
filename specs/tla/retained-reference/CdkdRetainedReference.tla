--------------------- MODULE CdkdRetainedReference ------------------------
(* go-to-k/cdkd#8260. Cloud Control and CloudFormation keep an app's
   ResiliencyPolicyArn after its removal from the template. Resilience Hub
   refuses the policy delete (409) until the last app using it is gone.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/analyzer/implicit-delete-deps.ts
     src/analyzer/connect-campaign-delete-edges.ts
     src/cli/commands/destroy-runner/superseded-schedule.ts
     src/deployment/deploy-engine/dependencies.ts
     src/provisioning/providers/apigateway/removal-restore.ts
     src/provisioning/providers/apigateway/stage-referent-detach.ts

   Drop models a successful update, including null removal. The template
   dependency disappears and the readback still names the policy. Each id
   denotes one physical copy, current or superseded. Assume a current
   readback, no conflicting recorded order, and successful app deletes.
   The scheduler may finish
   any ready delete first, including an unrelated policy. Waits models
   the shared per-resource edge (implicit-delete-deps.ts#IMPLICIT_DELETE_EDGE_KINDS), used in
   reverse creation order on destroy and directly by deploy removals
   (dependencies.ts#addImplicitDeleteDependencies). Project models the ordering imposed by the slots
   for paths crossing old copies (superseded-schedule.ts#levelsWithOldCopies). The current
   User depends on App1, and Policy1 depends on the current Base. This
   includes User -> old App1 -> old Policy1 -> Base. An unrelated replacement
   of an old app imposes no order and is omitted.

   With no projection, a current target can run in the same level as
   the user of an old copy. If that user is still present, the old copy's
   lower bound then crosses its upper bound and it goes to the last slot.
   Otherwise even the unprojected scheduler honors the copy's edge. *)

CONSTANTS Recover, Project
VARIABLES live, observed, declared, apps, policies, old, user, base, refused
vars == <<live, observed, declared, apps, policies, old, user, base, refused>>

Apps == {"App1", "App2"}
Policies == {"Policy1", "Policy2"}

Init(links) ==
  /\ live \in [Apps -> Policies]
  /\ declared = links
  /\ apps = Apps
  /\ policies = Policies
  /\ old \in SUBSET (Apps \cup Policies)
  /\ user = TRUE
  /\ base = TRUE
  /\ refused = FALSE

Start(links) ==
  /\ Init(links)
  /\ observed = [holders |-> live, targets |-> [p \in Policies |-> p]]

Drop ==
  /\ declared = Apps
  /\ declared' \in (SUBSET Apps) \ {Apps}
  /\ UNCHANGED <<live, observed, apps, policies, old, user, base, refused>>

Uses(a, p) ==
  IF a \in declared THEN live[a] = p
  ELSE Recover /\ observed.holders[a] = observed.targets[p]

HeldApp(a) == a \in old /\ a = "App1" /\ user

Waits(p) ==
  \E a \in apps : Uses(a, p) /\ (Project \/ p \in old \/ ~HeldApp(a))

HeldPolicy(p) ==
  p \in old /\ \E a \in apps : Uses(a, p) /\ (a \notin old \/ HeldApp(a))

DeleteUser ==
  /\ user
  /\ user' = FALSE
  /\ UNCHANGED <<live, observed, declared, apps, policies, old, base, refused>>

DeleteApp(a) ==
  /\ a # "App1" \/ ~user
  /\ apps' = apps \ {a}
  /\ UNCHANGED <<live, observed, declared, policies, old, user, base, refused>>

DeletePolicy(p) ==
  /\ ~Waits(p)
  /\ refused' = (\E a \in apps : live[a] = p)
  /\ policies' = IF refused' THEN policies ELSE policies \ {p}
  /\ UNCHANGED <<live, observed, declared, apps, old, user, base>>

DeleteBase ==
  /\ base
  /\ "Policy1" \notin policies \/ (~Project /\ HeldPolicy("Policy1"))
  /\ base' = FALSE
  /\ UNCHANGED <<live, observed, declared, apps, policies, old, user, refused>>

Next ==
  \/ Drop
  \/ /\ declared # Apps /\ ~refused
     /\ \/ DeleteUser
        \/ \E a \in apps : DeleteApp(a)
        \/ \E p \in policies : DeletePolicy(p)
        \/ DeleteBase

Spec == Start(Apps) /\ [][Next]_vars

(* #8313: a Campaign (App) names an InstanceOnboarding (Policy) by
   literal ConnectInstanceId. No template dependency exists to drop.
   Recover matches the literal to the onboarding for that instance.
   A DeletePolicy refusal stands for offboarding with live campaigns.
   #9678: likewise an SES ConfigurationSet (App) names a ContactList
   (Policy) by literal ContactListName; SES refuses to delete a list in use. *)
LiteralSpec == (Start({}) /\ old = {}) /\ [][Next]_vars

NoDeleteInUse ==
  /\ ~refused
  /\ user => "App1" \in apps
  /\ "Policy1" \in policies => base

(* #8328: each run represents one target type. A Route retains Target
   integrations/<id>, or a Stage retains DeploymentId. A physical copy has
   either a bare id and recorded parent or a Cloud Control composite ID.
   REST puts DeploymentId first. V2 puts ApiId first.
   The two copies share either the API or the child id, never both. *)
ApiKey(rest, api, id) == IF rest THEN <<id, api>> ELSE <<api, id>>
ApiTargetKey(rest, record) ==
  IF "pair" \in DOMAIN record THEN record.pair ELSE ApiKey(rest, record.api, record.id)

ApiStart ==
  /\ Init(Apps)
  /\ \E rest, sameApi \in BOOLEAN, bare \in SUBSET Policies :
       LET api[p \in Policies] == IF sameApi THEN "api" ELSE p
           child[p \in Policies] == IF sameApi THEN p ELSE "id"
           target[p \in Policies] ==
             IF p \in bare THEN [api |-> api[p], id |-> child[p]]
             ELSE [pair |-> IF rest THEN <<child[p], api[p]>> ELSE <<api[p], child[p]>>]
       IN observed =
            [holders |-> [a \in Apps |-> ApiKey(rest, api[live[a]], child[live[a]])],
             targets |-> [p \in Policies |-> ApiTargetKey(rest, target[p])]]

ApiSpec == ApiStart /\ [][Next]_vars

ExactApiEdges ==
  \A a \in apps, p \in policies : Uses(a, p) <=> live[a] = p

(* #10009, recurrence of #7538 (#10013: likewise a WebSocket Stage and its
   ClientCertificateId): a Stage (App) that STAYS in the stack keeps a
   removed DocumentationVersion, ClientCertificateId or CanarySetting, and the
   same or a later deploy removes the resource it names (Policy). No order
   helps, as the holder is never deleted. With Recover the stage lets go first,
   in its own update (removal-restore.ts#withKeptRemovals) or when the delete
   is refused (stage-referent-detach.ts#detachStackStages); a refused delete is
   sent again only after that. live moves with an edit made outside cdkd too, so
   the live value decides, never observed. *)
Removable(p) == p \in policies /\ \A a \in declared : live[a] # p

Detach(a) ==
  /\ Recover /\ a \notin declared /\ live[a] \in Policies /\ Removable(live[a])
  /\ live' = [live EXCEPT ![a] = "none"]
  /\ UNCHANGED <<observed, declared, apps, policies, old, user, base, refused>>

StayDelete(p) ==
  /\ declared # Apps /\ ~refused /\ Removable(p)
  /\ Recover => \A a \in apps : live[a] # p
  /\ refused' = (\E a \in apps : live[a] = p)
  /\ policies' = IF refused' THEN policies ELSE policies \ {p}
  /\ UNCHANGED <<live, observed, declared, apps, old, user, base>>

(* A hand edit moves a stage that keeps a value to another policy still there. *)
Edit(a) ==
  /\ a \notin declared /\ live[a] \in Policies
  /\ \E p \in policies : live' = [live EXCEPT ![a] = p]
  /\ UNCHANGED <<observed, declared, apps, policies, old, user, base, refused>>

StayNext ==
  \/ Drop
  \/ \E a \in Apps : Detach(a) \/ (~refused /\ Edit(a))
  \/ \E p \in Policies : StayDelete(p)

StaySpec ==
  /\ Start(Apps) /\ old = {}
  /\ [][StayNext]_vars
  /\ \A a \in Apps : SF_vars(Detach(a))
  /\ \A p \in Policies : SF_vars(StayDelete(p))

(* A detach that never lands leaves the delete waiting forever. *)
RemovedGoes ==
  \A p \in Policies : (declared # Apps /\ Removable(p)) ~> (p \notin policies)

DeclaredKept == \A a \in declared : live[a] \in policies
===========================================================================
