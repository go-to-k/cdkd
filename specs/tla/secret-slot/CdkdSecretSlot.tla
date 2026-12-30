--------------------------- MODULE CdkdSecretSlot ---------------------------
(* A renamed `AWS::SecretsManager::ResourcePolicy` or
   `AWS::SecretsManager::RotationSchedule` on AWS Emulator (go-to-k/cdkd#8351).
   Each is ONE slot on a secret: its resource policy, or its rotation
   settings.  A construct renamed (or moved) gets a new logical id, so the
   deploy creates the new record first and deletes the old one in its
   cleanup; both records name the same secret.  A failed deploy's rollback
   deletes the new record instead, the old one surviving.  A delete that
   clears the slot (`DeleteResourcePolicy`, `CancelRotateSecret`) clears what
   the surviving record wrote too.

   A Route 53 record set is the same kind of slot (go-to-k/cdkd#9723): a
   renamed construct with `deleteExisting` deletes the live record and
   creates its own, so both records name one zone, name and type.  There an
   unusable survivor warns and writes nothing instead of failing.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/secretsmanager-resource-policy-provider.ts
     src/provisioning/providers/secretsmanager-rotation-schedule-provider.ts
     src/provisioning/providers/secretsmanager-secret-slot.ts
     src/provisioning/providers/route53/record-holder.ts

   Code map:
     Create  create(): the slot now holds the record's value
     Delete  delete(): clears the slot; with Fix, while a surviving record of
             the same secret (`survivingHolderOfPhysicalId`) outlives the
             operation, writes THAT record's value instead.  The survivor's
             record may be unusable (`unread`, chosen per run: a required
             member missing): the delete then fails, writing nothing (the
             record kept for a re-run) *)
CONSTANTS Fix

VARIABLES slot, phase, survivor, unread

vars == <<slot, phase, survivor, unread>>

\* What a delete leaves, `keep` surviving.
Del(keep) == IF Fix THEN keep ELSE "none"
\* Whether the delete fails, writing nothing.
Fails == Fix /\ unread

Init == slot = "old" /\ phase = "start" /\ survivor = "old" /\ unread \in BOOLEAN

\* The renamed construct's create runs first.
CreateNew ==
  /\ phase = "start"
  /\ slot' = "new" /\ phase' = "created"
  /\ UNCHANGED <<survivor, unread>>

\* The deploy succeeds: its cleanup deletes the old record, the new one surviving.
Cleanup ==
  /\ phase = "created"
  /\ slot' = IF Fails THEN slot ELSE Del("new")
  /\ survivor' = "new" /\ phase' = IF Fails THEN "failed" ELSE "done"
  /\ UNCHANGED unread

\* The deploy fails after the create: the rollback deletes the new record.
Rollback ==
  /\ phase = "created"
  /\ slot' = IF Fails THEN slot ELSE Del("old")
  /\ survivor' = "old" /\ phase' = IF Fails THEN "failed" ELSE "done"
  /\ UNCHANGED unread

Done == phase \in {"done", "failed"} /\ UNCHANGED vars

Next == CreateNew \/ Cleanup \/ Rollback \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ slot \in {"old", "new", "none"}
  /\ phase \in {"start", "created", "done", "failed"} /\ survivor \in {"old", "new"}
  /\ unread \in BOOLEAN

\* Once the operation ends, the secret holds the surviving record's value.
SlotMatchesSurvivor == phase = "done" => slot = survivor
\* A failed delete reports itself and writes nothing: the slot is as the create left it.
FailedWritesNothing == phase = "failed" => slot = "new"
=============================================================================
