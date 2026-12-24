------------------------- MODULE CdkdLostResolvers -------------------------
(* AppSync stores a resolver in a field of the API's schema and deletes it
   when a schema update removes the field.  The deploy had no operation on the
   resolver, so its record stays and a rollback of the schema alone leaves it
   deleted (#9068).

   Up to two failed deploys in a row change the schema, each kept
   (`--no-rollback`); the rollback then reverts them newest first.  A
   resolver's create is refused while the live schema lacks its field.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/replay-lost-resolvers.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor.ts

   Code map:
     Forward     a deploy's schema update; AWS drops the resolver with the field
     Revert      replay-completed.ts#replayRollbackUnbound (or the failed pass in
                 rollback-executor.ts#replayFailedOperations) puts back the schema
                 that deploy found
     Check       replay-lost-resolvers.ts#recreateLostResolvers: reads the resolver,
                 re-creates one AWS reports gone; `silent` is the refusal for a
                 missing field, `named` any other failure,
                 which stops the rollback with its journal kept.  A resolver in a
                 nested stack below the schema's (#9099) takes the same step, from
                 the nested stack's record, which the step never writes

   ASSUMPTIONS: one API, one resolver on one field, recorded before the first
   of the deploys; a schema revert that fails keeps its journal and is retried,
   so only successful reverts are modelled; the resolver is not itself changed
   by the deploys (its own operation then reverts it, and Check leaves a
   resolver whose revert failed alone). *)
EXTENDS Naturals, Sequences

CONSTANT Restore

VARIABLES field, resolver, journal, phase, told

vars == <<field, resolver, journal, phase, told>>

Init ==
  /\ field = TRUE /\ resolver = TRUE
  /\ journal = <<>> /\ phase = "deploy" /\ told = "nothing"

Forward ==
  /\ phase = "deploy" /\ Len(journal) < 2
  /\ \E f \in BOOLEAN :
       /\ journal' = Append(journal, field)
       /\ field' = f
       /\ resolver' = (resolver /\ f)
  /\ UNCHANGED <<phase, told>>

Start ==
  /\ phase = "deploy" /\ Len(journal) > 0
  /\ phase' = "revert"
  /\ UNCHANGED <<field, resolver, journal, told>>

Revert ==
  /\ phase = "revert"
  /\ field' = journal[Len(journal)]
  /\ resolver' = (resolver /\ field')
  /\ journal' = SubSeq(journal, 1, Len(journal) - 1)
  /\ phase' = "check"
  /\ UNCHANGED told

Check ==
  /\ phase = "check"
  /\ IF ~Restore \/ resolver
       THEN UNCHANGED <<resolver, told>>
       ELSE IF ~field
         THEN told' = "silent" /\ UNCHANGED resolver
         ELSE \/ resolver' = TRUE /\ UNCHANGED told
              \/ told' = "named" /\ UNCHANGED resolver
  /\ phase' = IF told' = "named" \/ Len(journal) = 0 THEN "done" ELSE "revert"
  /\ UNCHANGED <<field, journal>>

Done == phase = "done" /\ UNCHANGED vars

Next == Forward \/ Start \/ Revert \/ Check \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ field \in BOOLEAN /\ resolver \in BOOLEAN
  /\ journal \in UNION {[1..n -> BOOLEAN] : n \in 0..2}
  /\ phase \in {"deploy", "revert", "check", "done"}
  /\ told \in {"nothing", "silent", "named"}

\* The rollback ends with the resolver back, or names it.
ResolverBackOrNamed == phase = "done" => resolver \/ told = "named"
=============================================================================
