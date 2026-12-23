---------------------- MODULE CdkdGeneratedNameOrder ----------------------
(* go-to-k/cdkd#9017. A resource whose name sits in a block (a Glue database,
   table or connection, a budget) and whose template declares none is
   replaced (--recreate-via-*, or the fallback after a refused update). The
   new copy asks for the generated name `Next`. Unless the old resource holds
   that very name, the create can come first. cdkd missed that for a name in
   a block and deleted the old one first.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/replacement-name-holder/rewritten.ts
     src/deployment/replacement-name-holder/holder-probe.ts
     src/deployment/replacement-name-holder/holder.ts
     src/deployment/deploy-engine/update-replace.ts
     src/deployment/deploy-engine/update-in-place/replace-fallback.ts
     src/deployment/deploy-engine/replacement/create-first.ts
     src/deployment/deploy-engine/update-replace/create-first.ts

   Moves is replacementGeneratedNameMoves. The old name is the current
   generated one, the one the create asks for (a stack without an instance
   id), an imported one, or one that ends in `|<Next>`: such a name may hold
   `|`, so the end of an id does not prove it. In "catalogThenNext" the part
   before `|` is the catalog id, which only a Cloud Control id carries.

   With --replace, a refused create-first deletes the old resource and tries
   again when replacementOldHoldsSentName says it holds the name.

   Not modelled: a Glue type created through Cloud Control on a stack without
   an instance id. AWS picks the name there, and cdkd deletes first. *)

CONSTANTS SeesNested, OrderReadsWholeName, HolderReadsWholeName
VARIABLES held, taken, phase, old, new
vars == <<held, taken, phase, old, new>>

Next_ == "next"
Names == {"current", Next_, "endsInNext", "catalogThenNext", "imported"}

Init ==
  /\ held \in Names
  /\ taken \in BOOLEAN
  \* Nobody else can hold the old resource's own name.
  /\ taken => held # Next_
  /\ phase = "plan"
  /\ old = TRUE
  /\ new = FALSE

LooksHeld(whole) ==
  held = Next_ \/ (~whole /\ held \in {"endsInNext", "catalogThenNext"})
Moves == SeesNested /\ ~LooksHeld(OrderReadsWholeName)

Plan ==
  /\ phase = "plan"
  /\ phase' = IF Moves THEN "createFirst" ELSE "deleteFirst"
  /\ UNCHANGED <<held, taken, old, new>>

DeleteOldFirst ==
  /\ phase = "deleteFirst"
  /\ old' = FALSE
  /\ phase' = "createAfterDelete"
  /\ UNCHANGED <<held, taken, new>>

Refused == taken \/ (old /\ held = Next_)

Create ==
  /\ phase \in {"createFirst", "createAfterDelete"}
  /\ new' = ~Refused
  /\ phase' = IF ~Refused THEN IF old THEN "cleanup" ELSE "done"
              ELSE IF old /\ LooksHeld(HolderReadsWholeName) THEN "deleteFirst"
              ELSE "failed"
  /\ UNCHANGED <<held, taken, old>>

DeleteOldLast ==
  /\ phase = "cleanup"
  /\ old' = FALSE
  /\ phase' = "done"
  /\ UNCHANGED <<held, taken, new>>

Next == Plan \/ DeleteOldFirst \/ Create \/ DeleteOldLast
Spec == Init /\ [][Next]_vars

\* A refused create leaves the old resource in place.
RefusedCreateKeepsOld == phase = "failed" => old
\* Create-first is never picked for a name the old resource itself holds.
FailsOnlyWhenTaken == phase = "failed" => taken
===========================================================================
