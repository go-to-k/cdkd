----------------------- MODULE CdkdExportIndexRegion -----------------------
(* #9249. One exports index holds one producer per export name across
   regions, the last writer's. CloudFormation scopes an export to its region,
   so Fn::ImportValue must bind its own region's producer, whichever producer
   published last and whatever its stack name.

   Cited files:
     src/state/export-index-region.ts
     src/state/export-index-store.ts
     src/deployment/intrinsic-resolver/cross-stack/import-value.ts
     src/cli/commands/local-state-loader.ts

   Two producers of one name: "home", in the consumer's region, and "away".
   Publish writes a producer's record and its index entry in one step.
   SameName says whether home's stack is named like away's. Prefer picks
   what a cross-region index entry yields to: "any" home producer
   (`src/state/export-index-region.ts#lookupExportForRegion`), only a home
   record of the entry's own stack name ("name", #5176), or nothing
   ("none"). An index miss scans the records, home region first. *)
EXTENDS Naturals

CONSTANTS Prefer, Imports
VARIABLES pub, idx, sameName, done, bound, homeSeen
vars == <<pub, idx, sameName, done, bound, homeSeen>>

Producers == {"home", "away"}

Init == /\ pub = [p \in Producers |-> FALSE]
        /\ idx = "none"
        /\ sameName \in BOOLEAN
        /\ done = 0
        /\ bound = "none"
        /\ homeSeen = FALSE

Publish(p) == /\ ~pub[p]
              /\ pub' = [pub EXCEPT ![p] = TRUE]
              /\ idx' = p
              /\ UNCHANGED <<sameName, done, bound, homeSeen>>

Yields == pub["home"] /\ (Prefer = "any" \/ (Prefer = "name" /\ sameName))

Answer == CASE idx = "home" -> "home"
            [] idx = "away" -> IF Yields THEN "home" ELSE "away"
            [] OTHER -> IF pub["home"] THEN "home" ELSE IF pub["away"] THEN "away" ELSE "none"

Import == /\ done < Imports
          /\ done' = done + 1
          /\ bound' = Answer
          /\ homeSeen' = pub["home"]
          /\ UNCHANGED <<pub, idx, sameName>>

Next == \/ \E p \in Producers : Publish(p)
        \/ Import
        \/ done = Imports /\ pub["home"] /\ pub["away"] /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars

TypeOK == /\ pub \in [Producers -> BOOLEAN]
          /\ idx \in {"none", "home", "away"}
          /\ done \in 0..Imports
          /\ bound \in {"none", "home", "away"}
\* The last import bound the consumer's region whenever that region published the name.
BindsOwnRegion == homeSeen => bound = "home"
=============================================================================
