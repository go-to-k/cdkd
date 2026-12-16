--------------------------- MODULE CdkdRuleRevert ---------------------------
(* A state-borne update of an `AWS::ElasticLoadBalancingV2::ListenerRule` on
   AWS Emulator (go-to-k/cdkd#8391): `drift --revert`, or a rollback replaying
   a record, restores the rule's priority and an `authenticate-oidc` action.
   No read returns the action's client secret, so the action may reach the
   update without one (`withSecret`, chosen per run: a recorded template
   that carried it, or a read-back / a record declaring
   `UseExistingClientSecret`).  The two writes are separate calls:
   `SetRulePriorities`, then `ModifyRule`.  MEASURED (AWS Emulator
   1.0.1237): `ModifyRule` accepts an OIDC action without a secret, with or
   without `UseExistingClientSecret`, and leaves the rule's secret EMPTY.

   The same model covers an `AWS::ElasticLoadBalancingV2::Listener`'s OIDC
   default action (go-to-k/cdkd#8399) with `OneCall`: its update sends the
   port and the default actions in ONE `ModifyListener`, whose emulator
   semantics are the same, and it refuses on AWS Emulator only. Its
   `Fix = FALSE` config is the read-back strip without the refusal, a design
   witness: before #8399 the read-back carried the secret, so a revert
   resent it.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/elbv2-listener-rule-emulator-provider.ts
     src/provisioning/providers/elbv2/listener.ts
     src/provisioning/providers/elbv2/oidc-secret.ts

   Code map (the model covers update() only; a replayed create() refuses in
   its `refuseCreate` pre-flight, before a delete-first rollback deletes the
   new copy, which the property twin, rule-revert-pbt-8391 under the unit
   tests, drives in the engine's order: pre-flight, delete, create):
     Refuse    update(): `refuseSecretlessOidc` throws (non-retryable) before
               any write when the action has no secret (`Fix`)
     Priority  update(): `SetRulePriorities`
     Modify    update(): `ModifyRule`, the emulator's semantics above

   `Fix = FALSE` is the provider as the first revision of PR #8392 shipped
   it: the state-borne action was sent as it was, with no refusal. *)
CONSTANTS Fix, OneCall

VARIABLES priority, secret, phase, withSecret

vars == <<priority, secret, phase, withSecret>>

Init ==
  /\ priority = "live" /\ secret = "set" /\ phase = "start"
  /\ withSecret \in BOOLEAN

Refuse ==
  /\ phase = "start"
  /\ phase' = IF Fix /\ ~withSecret THEN "refused" ELSE "sending"
  /\ UNCHANGED <<priority, secret, withSecret>>

\* A rule: `SetRulePriorities`, then `ModifyRule` below.
Priority ==
  /\ phase = "sending" /\ ~OneCall
  /\ priority' = "restored" /\ phase' = "priority"
  /\ UNCHANGED <<secret, withSecret>>

\* A listener: one `ModifyListener` carrying the port and the default actions.
Listener ==
  /\ phase = "sending" /\ OneCall
  /\ priority' = "restored"
  /\ secret' = IF withSecret THEN "set" ELSE "empty"
  /\ phase' = "done"
  /\ UNCHANGED withSecret

\* The emulator accepts the action, and keeps a secret only when it is sent.
Modify ==
  /\ phase = "priority"
  /\ secret' = IF withSecret THEN "set" ELSE "empty"
  /\ phase' = "done"
  /\ UNCHANGED <<priority, withSecret>>

Done == phase \in {"done", "refused"} /\ UNCHANGED vars

Next == Refuse \/ Priority \/ Listener \/ Modify \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ priority \in {"live", "restored"} /\ secret \in {"set", "empty"}
  /\ phase \in {"start", "sending", "priority", "done", "refused"} /\ withSecret \in BOOLEAN

\* No finished update leaves the OIDC action with an empty secret.
NoEmptySecret == phase = "done" => secret = "set" /\ priority = "restored"
\* A refused update writes nothing: the rule is as it was read.
RefusedWritesNothing == phase = "refused" => priority = "live" /\ secret = "set"
=============================================================================
