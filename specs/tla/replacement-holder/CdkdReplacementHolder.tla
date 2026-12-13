---------------------- MODULE CdkdReplacementHolder -----------------------
(* go-to-k/cdkd#8236. A subnet's current non-default ACL association held
   by this logical id blocks its own replacement when the provider can see
   only settled records. Two updates can overlap. Each provider may use its
   own old record without publishing it to the other update.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/stack-records-scope.ts
     src/deployment/deploy-engine/update-replace/create-first.ts
     src/deployment/deploy-engine/replacement/create-first.ts
     src/provisioning/foreign-create-holder.ts

   Begin and Finish bracket the unsettled interval in deployStackRecordsView.
   The ordinary and renamed create-first routes supply the provider's local
   evidence. A child lost with its parent, a retained copy and a different
   old type cannot supply it. Probe samples stackRecordHoldingKey at any
   point in that interval. A key abstracts the provider's match predicate
   (for the ACL, the resource type and exact association id). Distinct old
   and new keys let a probe distinguish a sibling's stale and current copies.
   We model forward lookups only, with no evidence from a prior attempt. *)

CONSTANT Scoped
VARIABLES plan, phase, probe
vars == <<plan, phase, probe>>

Ids == {"A", "B"}
Plans == {"ordinary", "renamed", "lost", "retained", "renamedRetained",
          "differentType", "renamedDifferentType"}
Old(i) == <<i, "old">>
New(i) == <<i, "new">>
Keys == {Old(i) : i \in Ids} \cup {New(i) : i \in Ids} \cup {<<"foreign", "old">>}

Init ==
  /\ plan \in [Ids -> Plans]
  /\ phase = [i \in Ids |-> "pending"]
  /\ probe = [caller |-> "none", key |-> <<"none", "old">>, found |-> FALSE]

Begin(i) ==
  /\ phase[i] = "pending"
  /\ phase' = [phase EXCEPT ![i] = "running"]
  /\ UNCHANGED <<plan, probe>>

Finish(i) ==
  /\ phase[i] = "running"
  /\ phase' = [phase EXCEPT ![i] = "finished"]
  /\ UNCHANGED <<plan, probe>>

Live == {IF phase[i] = "pending" THEN Old(i) ELSE New(i) :
           i \in {j \in Ids : phase[j] # "running"}}
Local(i) == IF Scoped /\ plan[i] \in {"ordinary", "renamed"} THEN {Old(i)} ELSE {}

Probe(i) ==
  /\ phase[i] = "running"
  /\ \E key \in Keys :
       probe' = [caller |-> i, key |-> key, found |-> key \in (Live \cup Local(i))]
  /\ UNCHANGED <<plan, phase>>

Next == /\ probe.caller = "none"
        /\ \E i \in Ids : Begin(i) \/ Finish(i) \/ Probe(i)
Spec == Init /\ [][Next]_vars

\* The caller can move off its own key. Other keys match only a settled
\* record, at the instant of the probe, even when both updates are running.
HolderScope ==
  probe.caller # "none" =>
    (probe.found <=>
      \E i \in Ids :
        \/ /\ probe.key = Old(i)
           /\ \/ phase[i] = "pending"
              \/ i = probe.caller /\ plan[i] \in {"ordinary", "renamed"}
        \/ /\ probe.key = New(i)
           /\ phase[i] = "finished")
===========================================================================
