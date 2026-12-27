------------------------ MODULE CdkdInRunConsumerOrder ------------------------
(***************************************************************************)
(* One `cdkd deploy` run holding a producer P that changes an export and a *)
(* consumer C whose record imports it: P's in-use export check against C's *)
(* deploy in the same run (go-to-k/cdkd#9250).                             *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/deployment/deploy-engine/deploy-flow/plan-checks.ts               *)
(*   src/deployment/in-run-consumers.ts                                    *)
(*   src/cli/commands/deploy/dependency-closure.ts                         *)
(*   src/analyzer/cross-stack-deps.ts                                      *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 edge: the run's work graph makes C wait for P (a declared           *)
(*     dependency, or an import and export name both read statically by    *)
(*     cross-stack-deps). imports: C's new template reads the export.      *)
(*     Both are chosen at Init, so one config covers every pair.           *)
(*  A2 With edge, C starts only after P has finished; a refused P cancels  *)
(*     C. Without it, C runs at any point relative to P's check.           *)
(*  A3 P's check (refuseInUseExports) reads C's record: C is a consumer    *)
(*     while its record lists the import (held # "none"). A refusal leaves *)
(*     the export unchanged; a pass moves it to "new".                     *)
(*  A4 C's deploy resolves the export's current value when it imports it,  *)
(*     and records no import when it does not. The consumer's post-save    *)
(*     lock read (go-to-k/cdkd#9308) is outside the model: here C's whole  *)
(*     deploy may finish before P's lock names the export.                 *)
(*  A5 Exempt = "inRun" exempts every consumer of the run (main before     *)
(*     #9250); "ordered" exempts one the graph orders after P, or one     *)
(*     whose template imports none of the changed exports.                 *)
(*  A6 P's pass replaces what the export names. The old copy is kept for   *)
(*     C while the cleanup hold (consumer-cleanup-hold.ts) knows that C    *)
(*     imports it, and is deleted once C deployed; without a hold P's own  *)
(*     deploy deletes it. nested: only a nested template of C names the    *)
(*     import. Hold = "rootImports" sees imports of root templates only;   *)
(*     "runsAfter" counts every stack a consumer with nested stacks runs   *)
(*     after.                                                              *)
(*  A7 C's deploy may fail, or finish and leave its nested stack as it was *)
(*     ("left"); both keep the old value. Modelled for an ordered C that   *)
(*     imports: a failed C that dropped the import is outside the model.   *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Exempt, Hold

ASSUME Exempt \in {"inRun", "ordered"}
ASSUME Hold \in {"rootImports", "runsAfter"}

VARIABLES edge, imports, nested, p, c, export, held, oldCopy

vars == <<edge, imports, nested, p, c, export, held, oldCopy>>

Exempts ==
  IF Exempt = "inRun" THEN TRUE ELSE edge \/ ~imports

Holds == edge /\ imports /\ (Hold = "runsAfter" \/ ~nested)

Init ==
  /\ edge \in BOOLEAN
  /\ imports \in BOOLEAN
  /\ nested \in BOOLEAN
  /\ oldCopy = "live"
  /\ p = "pending"
  /\ c = "pending"
  /\ export = "old"
  /\ held = "old"

ProducerCheck ==
  /\ p = "pending"
  /\ IF held # "none" /\ ~Exempts
       THEN /\ p' = "refused"
            /\ UNCHANGED <<export, oldCopy>>
       ELSE /\ p' = "done"
            /\ export' = "new"
            /\ oldCopy' = IF Holds THEN "kept" ELSE "gone"
  /\ UNCHANGED <<edge, imports, nested, c, held>>

ConsumerDeploy ==
  /\ c = "pending"
  /\ edge => p = "done"
  /\ c' = "done"
  /\ held' = IF imports THEN export ELSE "none"
  /\ oldCopy' = IF oldCopy = "kept" THEN "gone" ELSE oldCopy
  /\ UNCHANGED <<edge, imports, nested, p, export>>

ConsumerKeepsOld ==
  /\ c = "pending"
  /\ edge /\ imports /\ p = "done"
  /\ \/ c' = "failed"
     \/ nested /\ c' = "left"
  /\ UNCHANGED <<edge, imports, nested, p, export, held, oldCopy>>

ConsumerCancelled ==
  /\ c = "pending"
  /\ edge /\ p = "refused"
  /\ c' = "cancelled"
  /\ UNCHANGED <<edge, imports, nested, p, export, held, oldCopy>>

Done == p # "pending" /\ c # "pending"

Next ==
  \/ ProducerCheck \/ ConsumerDeploy \/ ConsumerKeepsOld \/ ConsumerCancelled
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(ProducerCheck \/ ConsumerDeploy \/ ConsumerCancelled)

TypeOK ==
  /\ edge \in BOOLEAN /\ imports \in BOOLEAN /\ nested \in BOOLEAN
  /\ oldCopy \in {"live", "kept", "gone"}
  /\ p \in {"pending", "done", "refused"}
  /\ c \in {"pending", "done", "left", "failed", "cancelled"}
  /\ export \in {"old", "new"}
  /\ held \in {"none", "old", "new"}

\* When the run ends, a deployed C never holds a value P no longer exports.
NoStaleImport == (Done /\ c = "done") => ~(export = "new" /\ held = "old")

\* A C that keeps the old value keeps the resource it names.
NoDanglingImport == (c \in {"left", "failed"} /\ held = "old") => oldCopy # "gone"

\* P is refused only over a consumer that may read the old value.
NoNeedlessRefusal == p = "refused" => (imports /\ ~edge)
================================================================================
