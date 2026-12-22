------------------------- MODULE CdkdTopicRecreate -------------------------
(* A user-named SNS topic deleted and created again under the same name in
   one deploy (`--recreate-via-cc-api` / `--recreate-via-sdk-provider`, the
   update-failure fallback, a delete-first `--replace`), then destroyed, with
   one `AWS::SNS::Subscription` the stack records (go-to-k/cdkd#8229).

   AWS trait, measured on real AWS (SDK `DeleteTopic` and Cloud Control
   `DeleteResource` alike, us-east-1): the topic's subscriptions OUTLIVE its
   delete.  The account-wide `ListSubscriptions` still listed each one more
   than five minutes later, `GetSubscriptionAttributes` read it and
   `Unsubscribe` removed it; a topic created again under the name in that
   window got its deliveries beside the new subscription, and a later delete
   of the topic did not remove it.  `Unsubscribe` before the delete left
   nothing listed.

   The engine re-creates a child stored in a parent it re-created under the
   same physical id WITHOUT deleting the old one
   (src/deployment/child-of-recreated-parent.ts#CHILD_STORED_IN_PARENT, mode `recreate`), so
   before the fix the old subscription stayed live and untracked.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/sns-topic/delete.ts
     src/provisioning/providers/sns-topic/unsubscribe-before-delete.ts
     src/provisioning/cloud-control/delete.ts
     src/deployment/child-of-recreated-parent.ts

   Code map:
     Sweep        sns-topic/delete.ts#deleteImpl (SDK route) and cloud-control/delete.ts#deleteInIdLogScope
                  (Cloud Control route), each before the topic's delete:
                  every listed subscription is unsubscribed
                  (unsubscribe-before-delete.ts#unsubscribeOne), the listing is read again
                  (unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions) and one still listed after
                  the last pass refuses the delete (unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions)
     DeleteTopic  sns-topic/delete.ts#deleteImpl / Cloud Control DeleteResource; leaves `live`
     CreateTopic  the re-create under the same name
     ReChild      child-of-recreated-parent.ts#CHILD_STORED_IN_PARENT: a new subscription,
                  recorded in place of the old record, the old one never
                  unsubscribed
     Destroy      the subscription's own delete (Unsubscribe of the recorded
                  one), then the topic's delete with its sweep

   ASSUMPTIONS: AWS never removes an outliving subscription on its own within
   the model (none was gone after five minutes, nor after a destroy); an
   `Unsubscribe` that answers success removes the subscription (the re-read
   refuses otherwise, which the model does not need); the sweep is granted (a
   re-create's delete refuses an ungranted one before DeleteTopic, a destroy
   warns, neither modelled); the topic declares no archive policy (DeleteTopic
   refuses it, and nothing is swept).  A subscription made
   outside the stack is not modelled: the sweep removes it like any other, as
   `DeleteTopic` was documented to. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Sweep, Recreates

VARIABLES topic, live, recorded, nextId, phase, done

vars == <<topic, live, recorded, nextId, phase, done>>

Init ==
  /\ topic = "live" /\ live = {1} /\ recorded = {1} /\ nextId = 2
  /\ phase = "idle" /\ done = 0

BeginRecreate ==
  /\ phase = "idle" /\ topic = "live" /\ done < Recreates
  /\ phase' = "r-sweep"
  /\ UNCHANGED <<topic, live, recorded, nextId, done>>

\* The topic delete's sweep (a no-op before the fix).
SweepStep(from, to) ==
  /\ phase = from
  /\ live' = IF Sweep THEN {} ELSE live
  /\ phase' = to
  /\ UNCHANGED <<topic, recorded, nextId, done>>

\* DeleteTopic: the topic goes, its subscriptions stay live (the AWS trait).
DeleteTopic(from, to) ==
  /\ phase = from
  /\ topic' = "gone" /\ phase' = to
  /\ UNCHANGED <<live, recorded, nextId, done>>

CreateTopic ==
  /\ phase = "r-create"
  /\ topic' = "live" /\ phase' = "r-child"
  /\ UNCHANGED <<live, recorded, nextId, done>>

\* The child is re-created, never deleted: the old record is replaced.
ReChild ==
  /\ phase = "r-child"
  /\ live' = live \cup {nextId} /\ recorded' = {nextId}
  /\ nextId' = nextId + 1 /\ done' = done + 1 /\ phase' = "idle"
  /\ UNCHANGED topic

\* destroy: the subscription's own delete, then the topic's.
DestroyChild ==
  /\ phase = "idle" /\ topic = "live"
  /\ live' = live \ recorded /\ recorded' = {}
  /\ phase' = "d-sweep"
  /\ UNCHANGED <<topic, nextId, done>>

Destroyed == phase = "destroyed" /\ UNCHANGED vars

Next ==
  \/ BeginRecreate
  \/ SweepStep("r-sweep", "r-delete")
  \/ DeleteTopic("r-delete", "r-create")
  \/ CreateTopic
  \/ ReChild
  \/ DestroyChild
  \/ SweepStep("d-sweep", "d-delete")
  \/ DeleteTopic("d-delete", "destroyed")
  \/ Destroyed

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ topic \in {"live", "gone"}
  /\ live \subseteq 1..(Recreates + 1) /\ recorded \subseteq 1..(Recreates + 1)
  /\ nextId \in 2..(Recreates + 2) /\ done \in 0..Recreates
  /\ phase \in {"idle", "r-sweep", "r-delete", "r-create", "r-child",
                "d-sweep", "d-delete", "destroyed"}

\* Between operations, every live subscription on the topic's name is one
\* cdkd records: no duplicate delivery, and nothing a destroy leaves.
NoUntrackedSubscription ==
  phase \in {"idle", "destroyed"} => live \subseteq recorded
=============================================================================
