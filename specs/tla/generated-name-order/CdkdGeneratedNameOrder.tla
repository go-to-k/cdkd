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
     src/deployment/delete-first-replacement-types.ts

   Moves is replacementGeneratedNameMoves. The old name is the current
   generated one, the one the create asks for (a stack without an instance
   id), an imported one, or one that ends in `|<Next>`: such a name may hold
   `|`, so the end of an id does not prove it. In "catalogThenNext" the part
   before `|` is the catalog id, which only a Cloud Control id carries.

   With --replace, a refused create-first deletes the old resource and tries
   again when replacementOldHoldsSentName says it holds the name.

   SeesNested also stands for a type whose SDK provider names a legacy stack's
   resource by its logical id (#9133): its generated name was unknown on the
   way back from Cloud Control, so cdkd deleted first. `inUse` is a resource of
   the stack that still names the old one, so AWS refuses a delete-first.
   `slot` is a value only one copy may hold besides the name (a Glue workflow's
   one start trigger); SeesSlot is the planner keeping delete-first for it.

   "none" is a type whose id and template hold no name, which CloudFormation
   replaces delete-first (#9704): a transit gateway route, a CIDR reservation.
   Its create comes first; when the old copy's slot refuses it,
   ReadsStrategy is cdkd deleting the old one then, as the type's registry
   schema states. Without it cdkd could not show who held the slot and failed.
   When another resource holds what a "none" type asks for, the template moved
   it, so the old copy does not (`slot` is false): SeesSlotMoved is cdkd
   comparing the two, and deleting nothing.

   Not modelled: a Glue type created through Cloud Control on a stack without
   an instance id. AWS picks the name there, and cdkd deletes first. Nor a
   reader or a slot beside an old name that may be the next one, or a slot
   whose next name another resource holds: no order works there. *)

CONSTANTS SeesNested, OrderReadsWholeName, HolderReadsWholeName, SeesSlot, ReadsStrategy,
          SeesSlotMoved
VARIABLES held, taken, inUse, slot, phase, old, new
vars == <<held, taken, inUse, slot, phase, old, new>>

Next_ == "next"
Names == {"current", Next_, "endsInNext", "catalogThenNext", "imported", "none"}

Init ==
  /\ held \in Names
  /\ taken \in BOOLEAN
  \* Nobody else can hold the old resource's own name.
  /\ taken => held # Next_
  /\ inUse \in BOOLEAN
  /\ slot \in BOOLEAN
  /\ ~(inUse /\ slot)
  /\ (inUse \/ slot) => held \in {"current", "imported", "none"}
  /\ slot => ~taken
  /\ phase = "plan"
  /\ old = TRUE
  /\ new = FALSE

LooksHeld(whole) ==
  held = Next_ \/ (~whole /\ held \in {"endsInNext", "catalogThenNext"})
Moves == held = "none" \/ (SeesNested /\ ~LooksHeld(OrderReadsWholeName) /\ ~(SeesSlot /\ slot))

Plan ==
  /\ phase = "plan"
  /\ phase' = IF Moves THEN "createFirst" ELSE "deleteFirst"
  /\ UNCHANGED <<held, taken, inUse, slot, old, new>>

\* AWS refuses the delete while a resource of the stack still names the old one.
DeleteOldFirst ==
  /\ phase = "deleteFirst"
  /\ old' = inUse
  /\ phase' = IF inUse THEN "failed" ELSE "createAfterDelete"
  /\ UNCHANGED <<held, taken, inUse, slot, new>>

Refused == taken \/ (old /\ held = Next_) \/ (old /\ slot)

Create ==
  /\ phase \in {"createFirst", "createAfterDelete"}
  /\ new' = ~Refused
  /\ phase' = IF ~Refused THEN IF old THEN "cleanup" ELSE "done"
              ELSE IF old /\ (LooksHeld(HolderReadsWholeName) \/ (ReadsStrategy /\ held = "none" /\ (SeesSlotMoved => slot)))
                   THEN "deleteFirst"
              ELSE "failed"
  /\ UNCHANGED <<held, taken, inUse, slot, old>>

DeleteOldLast ==
  /\ phase = "cleanup"
  /\ old' = FALSE
  /\ phase' = "done"
  /\ UNCHANGED <<held, taken, inUse, slot, new>>

Next == Plan \/ DeleteOldFirst \/ Create \/ DeleteOldLast
Spec == Init /\ [][Next]_vars

\* A refused create leaves the old resource in place.
RefusedCreateKeepsOld == phase = "failed" => old
\* A deploy fails only on a name another resource holds: never on the old one's own name, slot or readers.
FailsOnlyWhenTaken == phase = "failed" => taken
===========================================================================
