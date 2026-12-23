---------------------- MODULE CdkdGeneratedNameOrder ----------------------
(* go-to-k/cdkd#9017. A resource whose template declares no name is replaced
   (--recreate-via-*, or the fallback after a refused update). On a stack
   with an instance id the new copy asks for the next generated name, so it
   can be created before the old one is deleted. cdkd missed that for a name
   nested in a block (a Glue database, table or connection, a budget) and
   deleted the old one first.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/replacement-name-holder/rewritten.ts
     src/deployment/deploy-engine/update-in-place/replace-fallback.ts
     src/deployment/deploy-engine/replacement/create-first.ts

   Moves is replacementGeneratedNameMoves. Another resource may hold the next
   name, and then the create is refused. Without an instance id the new copy
   takes the old one's name, which nobody else can hold: delete-first is the
   only order. *)

CONSTANT SeesNested
VARIABLES nested, suffixed, taken, phase, old, new
vars == <<nested, suffixed, taken, phase, old, new>>

Init ==
  /\ nested \in BOOLEAN
  /\ suffixed \in BOOLEAN
  /\ taken \in BOOLEAN
  /\ taken => suffixed
  /\ phase = "plan"
  /\ old = TRUE
  /\ new = FALSE

Moves == suffixed /\ (nested => SeesNested)

Plan ==
  /\ phase = "plan"
  /\ phase' = IF Moves THEN "createFirst" ELSE "deleteFirst"
  /\ UNCHANGED <<nested, suffixed, taken, old, new>>

DeleteOldFirst ==
  /\ phase = "deleteFirst"
  /\ old' = FALSE
  /\ phase' = "createAfterDelete"
  /\ UNCHANGED <<nested, suffixed, taken, new>>

Create ==
  /\ phase \in {"createFirst", "createAfterDelete"}
  /\ new' = ~taken
  /\ phase' = IF taken THEN "failed" ELSE IF old THEN "cleanup" ELSE "done"
  /\ UNCHANGED <<nested, suffixed, taken, old>>

DeleteOldLast ==
  /\ phase = "cleanup"
  /\ old' = FALSE
  /\ phase' = "done"
  /\ UNCHANGED <<nested, suffixed, taken, new>>

Next == Plan \/ DeleteOldFirst \/ Create \/ DeleteOldLast
Spec == Init /\ [][Next]_vars

\* A refused create leaves the old resource in place.
RefusedCreateKeepsOld == phase = "failed" => old
OneCopyWhenDone == phase = "done" => new /\ ~old
===========================================================================
