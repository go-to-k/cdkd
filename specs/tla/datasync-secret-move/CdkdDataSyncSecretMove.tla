---------------------- MODULE CdkdDataSyncSecretMove ----------------------
(* A deploy moves a DataSync location from the secret DataSync manages to a
   customer-managed one, fails on another resource, and the rollback moves the
   location back (go-to-k/cdkd#8907).  DataSync then stores a new secret under
   the name of the one it deleted seconds before, which Secrets Manager still
   holds: "Unable to write secret in Secrets Manager".  Measured (us-east-1,
   2026-12-22): refused for 12-31 s, then accepted.  CloudFormation's own
   rollback can end in UPDATE_ROLLBACK_FAILED on it.  DataSync answers with
   the same text when the KMS key is pending deletion, and accepts the update
   without the key.

   The template may have dropped CmkSecretConfig earlier, while AWS kept the
   key on the secret; the move reads that key before it takes it off.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/datasync-secret-move.ts

   Code map:
     Init     the revert's patch.  Readd (main):
              datasync-secret-move.ts#withDataSyncSecretMove adds the key the
              move took off, or in a later process the one the restored
              record observed, when the template does not declare it
     Send     datasync-secret-move.ts#resendWhileSecretNameHeld, one attempt;
              re-sent while resends < Budget (SECRET_RESEND_DELAYS_MS)
     DropKey  the last send without a key that the template does not declare,
              with a warning (DropDeadKey, main)
     Not modelled, pinned by unit tests (datasync-secret-move-8907.test.ts):
     a later process whose record observed nothing (warned, no key), the
     resource deadline (one too short for the next wait also ends the revert
     before DropKey), Ctrl-C, the budget shared by the callers that
     re-send around this one.

   AWS traits (per run):
     hold     re-send waits Secrets Manager still holds the name (0..Bound)
     usable   the KMS key still works; a declared key is assumed to

   ASSUMPTION: Bound <= Budget.  The waits sum to 60 s, about twice the
   longest hold measured; a longer one still surfaces the refusal. *)
EXTENDS Naturals

CONSTANTS Bound, Budget, Readd, DropDeadKey

VARIABLES hold, usable, declared, keyed, resends, phase, stored, warned

vars == <<hold, usable, declared, keyed, resends, phase, stored, warned>>

Init ==
  /\ hold \in 0..Bound /\ declared \in BOOLEAN
  /\ usable \in (IF declared THEN {TRUE} ELSE BOOLEAN)
  /\ keyed = (declared \/ Readd)
  /\ resends = 0 /\ phase = "send" /\ stored = "none" /\ warned = FALSE

Accepted == hold = 0 /\ (keyed => usable)

Send ==
  /\ phase = "send"
  /\ IF Accepted
       THEN phase' = "ok" /\ stored' = (IF keyed THEN "key" ELSE "managed")
            /\ UNCHANGED <<hold, resends>>
     ELSE IF resends < Budget
       THEN resends' = resends + 1 /\ hold' = (IF hold > 0 THEN hold - 1 ELSE 0)
            /\ UNCHANGED <<phase, stored>>
     ELSE phase' = (IF DropDeadKey /\ keyed /\ ~declared THEN "dropkey" ELSE "failed")
          /\ UNCHANGED <<hold, resends, stored>>
  /\ UNCHANGED <<usable, declared, keyed, warned>>

DropKey ==
  /\ phase = "dropkey" /\ keyed' = FALSE
  /\ IF hold = 0 THEN phase' = "ok" /\ stored' = "managed" /\ warned' = TRUE
     ELSE phase' = "failed" /\ UNCHANGED <<stored, warned>>
  /\ UNCHANGED <<hold, usable, declared, resends>>

Done == phase \in {"ok", "failed"} /\ UNCHANGED vars

Next == Send \/ DropKey \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ hold \in 0..Bound /\ resends \in 0..Budget
  /\ phase \in {"send", "dropkey", "ok", "failed"}
  /\ stored \in {"none", "key", "managed"}
  /\ {usable, declared, keyed, warned} \subseteq BOOLEAN

\* The rollback completes: the location is never left on the failed deploy's secret.
RevertCompletes == phase # "failed"
\* A usable key is back, and an unusable one is never given up silently.
KeyRestored == phase = "ok" => (IF usable THEN stored = "key" ELSE warned)
=============================================================================
