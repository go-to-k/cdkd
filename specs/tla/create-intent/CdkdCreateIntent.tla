--------------------------- MODULE CdkdCreateIntent ---------------------------
(* A deploy killed while it creates a resource whose create refuses a taken
   name, at the name cdkd derives from the logical id (go-to-k/cdkd#9139).
   The kill can land after AWS made the resource and before the state record
   names it. What runs next is the same template, a template without the
   resource, or a destroy.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/generated-name-guard.ts
     src/deployment/deploy-engine/deploy-flow/unrecorded-creates.ts
     src/cli/commands/destroy-runner/ledger-only-creates.ts
     src/deployment/deploy-engine/name-collision.ts

   Code map:
     Plan      generated-name-guard.ts#recordPlannedIntents: the create-by-name
               intent is written before the create is sent (RecordsIntent)
     Send      the create call; AWS makes the resource
     Return    the create returned and its record was saved;
               generated-name-guard.ts#settle drops the intent
     Kill      kill -9 after Plan: nothing more runs in that process
     Rerun     the same template again, failing before its create is sent (another
               resource fails first, a Ctrl-C) or refused with a known outcome:
               generated-name-guard.ts#settle keeps the earlier run's intent
               unless this create returned (KeepsEarlier)
     Same      the next deploy of the same template: the create collides, and
               name-collision.ts#orphanedNameCollisionAdvice names the cause
               from generated-name-guard.ts#earlierUnfinishedCreate
     Without   a successful deploy whose template lacks the resource, with or
               without changes: unrecorded-creates.ts#warnOfUnrecordedCreates
               warns of each intent no record holds, then drops it (WarnsLeft)
     Destroy   destroy-runner/ledger-only-creates.ts#ledgerOnlyCreatesKeepRecord
               warns of each intent no record names; the ledger goes with the
               state (WarnsLeft)

   Limits (not modelled): a create that fails with a known outcome (its intent
   is dropped at the settle, the resource was never made); the ledger write
   failing (the create still goes, with a warning). *)

CONSTANTS RecordsIntent, WarnsLeft, KeepsEarlier

VARIABLES aws, recorded, intent, told, phase, collidedCause

vars == <<aws, recorded, intent, told, phase, collidedCause>>

Init ==
  /\ aws = FALSE /\ recorded = FALSE /\ intent = FALSE /\ told = FALSE
  /\ phase = "plan" /\ collidedCause = "none"

Plan ==
  /\ phase = "plan"
  /\ intent' = RecordsIntent
  /\ phase' = "send"
  /\ UNCHANGED <<aws, recorded, told, collidedCause>>

Send ==
  /\ phase = "send"
  /\ aws' = TRUE
  /\ phase' = "sent"
  /\ UNCHANGED <<recorded, intent, told, collidedCause>>

Return ==
  /\ phase = "sent"
  /\ recorded' = TRUE /\ intent' = FALSE
  /\ phase' = "done"
  /\ UNCHANGED <<aws, told, collidedCause>>

Kill ==
  /\ phase \in {"send", "sent"}
  /\ phase' = "killed"
  /\ UNCHANGED <<aws, recorded, intent, told, collidedCause>>

Same ==
  /\ phase = "killed" /\ aws
  /\ collidedCause' = IF intent THEN "unfinished" ELSE "unknown"
  /\ told' = TRUE
  /\ phase' = "done"
  /\ UNCHANGED <<aws, recorded, intent>>

Rerun ==
  /\ phase = "killed"
  /\ intent' = (intent /\ KeepsEarlier)
  /\ UNCHANGED <<aws, recorded, told, phase, collidedCause>>

Leave(next) ==
  /\ phase = "killed"
  /\ told' = (told \/ (WarnsLeft /\ intent))
  /\ intent' = FALSE
  /\ phase' = next
  /\ UNCHANGED <<aws, recorded, collidedCause>>

Without == Leave("done")
Destroy == Leave("done")

Next == Plan \/ Send \/ Return \/ Kill \/ Rerun \/ Same \/ Without \/ Destroy
Spec == Init /\ [][Next]_vars

\* No run ends with a resource in AWS that no record names and nobody was told of.
NoSilentLeak == phase = "done" => (aws /\ ~recorded => told)
\* A collision over the killed run's own resource names that run as its cause.
CauseNamed == collidedCause # "unknown"
===============================================================================
