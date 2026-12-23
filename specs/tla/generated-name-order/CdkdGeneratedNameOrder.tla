---------------------- MODULE CdkdGeneratedNameOrder ----------------------
(* go-to-k/cdkd#9017. A resource whose name sits in a block (a Glue database,
   table or connection, a budget) and whose template declares none is
   replaced (--recreate-via-*, or the fallback after a refused update). The
   new copy asks for the generated name `Next`. Unless the old resource holds
   that very name, the create can come first. cdkd missed that for a name in
   a block and deleted the old one first.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/replacement-name-holder/rewritten.ts
     src/deployment/deploy-engine/update-replace.ts
     src/deployment/deploy-engine/update-in-place/replace-fallback.ts
     src/deployment/deploy-engine/replacement/create-first.ts

   Moves is replacementGeneratedNameMoves. The old name is the current
   generated one, the one the create asks for (a stack without an instance
   id), an imported one, or one that ends in `|<Next>`: such a name may hold
   `|`, so the end of an id does not prove it. *)

CONSTANTS SeesNested, WholeId
VARIABLES held, taken, phase, old, new
vars == <<held, taken, phase, old, new>>

Next_ == "next"
Names == {"current", Next_, "endsInNext", "imported"}

Init ==
  /\ held \in Names
  /\ taken \in BOOLEAN
  \* Nobody else can hold the old resource's own name.
  /\ taken => held # Next_
  /\ phase = "plan"
  /\ old = TRUE
  /\ new = FALSE

LooksHeld == held = Next_ \/ (~WholeId /\ held = "endsInNext")
Moves == SeesNested /\ ~LooksHeld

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
  /\ phase' = IF Refused THEN "failed" ELSE IF old THEN "cleanup" ELSE "done"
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
