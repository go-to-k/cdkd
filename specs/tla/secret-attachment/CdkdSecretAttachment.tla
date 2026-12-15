------------------------ MODULE CdkdSecretAttachment ------------------------
(* A renamed `AWS::SecretsManager::SecretTargetAttachment` on AWS Emulator
   (go-to-k/cdkd#8349).  The attachment is keys in a secret's JSON: `engine`,
   `host`, `port` and the target's identifier key.  A construct renamed (or
   moved) gets a new logical id, so the deploy creates the new record first
   and deletes the old one in its cleanup; both records name the same secret.
   A failed deploy's rollback deletes the new record instead, the old one
   surviving.  A delete that only removes its own keys strips the keys the
   surviving record wrote too (`engine`, `host`, `port` are shared by every
   target type), so the secret ends with no connection information.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/secretsmanager-secret-target-attachment-provider.ts

   Code map:
     Create  create(): merges the target's keys, each now naming that record
     Delete  delete(): removes the deleted record's keys; with Fix, the
             surviving record of the same secret (`survivingHolderOfPhysicalId`)
             then has its target's information written back
             (`survivorConnection`)
   Each key's value is modelled by the record whose target it describes. *)
EXTENDS FiniteSets

CONSTANTS Fix

VARIABLES secret, oldType, newType, phase, survivor

vars == <<secret, oldType, newType, phase, survivor>>

Types == {"cluster", "instance"}
Keys == {"engine", "host", "port", "clusterId", "instanceId"}
KeysOf(t) == IF t = "cluster" THEN {"engine", "host", "port", "clusterId"}
             ELSE {"engine", "host", "port", "instanceId"}

\* What `rec` writes over `s`: each of its type's keys names it.
Merge(s, rec, t) == [k \in Keys |-> IF k \in KeysOf(t) THEN rec ELSE s[k]]
\* What a delete of `rec` (type `t`) leaves, the record `keep` (type `kt`) surviving.
Del(s, t, keep, kt) ==
  LET removed == [k \in Keys |-> IF k \in KeysOf(t) THEN "none" ELSE s[k]]
  IN IF Fix THEN Merge(removed, keep, kt) ELSE removed

Init ==
  /\ oldType \in Types /\ newType \in Types
  /\ secret = [k \in Keys |-> IF k \in KeysOf(oldType) THEN "old" ELSE "none"]
  /\ phase = "start" /\ survivor = "old"

\* The renamed construct's create runs first.
CreateNew ==
  /\ phase = "start"
  /\ secret' = Merge(secret, "new", newType)
  /\ phase' = "created"
  /\ UNCHANGED <<oldType, newType, survivor>>

\* The deploy succeeds: its cleanup deletes the old record, the new one surviving.
Cleanup ==
  /\ phase = "created"
  /\ secret' = Del(secret, oldType, "new", newType)
  /\ survivor' = "new" /\ phase' = "done"
  /\ UNCHANGED <<oldType, newType>>

\* The deploy fails after the create: the rollback deletes the new record.
Rollback ==
  /\ phase = "created"
  /\ secret' = Del(secret, newType, "old", oldType)
  /\ survivor' = "old" /\ phase' = "done"
  /\ UNCHANGED <<oldType, newType>>

Done == phase = "done" /\ UNCHANGED vars

Next == CreateNew \/ Cleanup \/ Rollback \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ secret \in [Keys -> {"old", "new", "none"}]
  /\ oldType \in Types /\ newType \in Types
  /\ phase \in {"start", "created", "done"} /\ survivor \in {"old", "new"}

\* Once the operation ends, the secret holds exactly the surviving record's
\* attachment: each of its keys describes its target, and no other key is left.
SecretMatchesSurvivor ==
  phase = "done" =>
    LET t == IF survivor = "old" THEN oldType ELSE newType
    IN \A k \in Keys : secret[k] = IF k \in KeysOf(t) THEN survivor ELSE "none"
=============================================================================
