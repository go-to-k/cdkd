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
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Exempt

ASSUME Exempt \in {"inRun", "ordered"}

VARIABLES edge, imports, p, c, export, held

vars == <<edge, imports, p, c, export, held>>

Exempts ==
  IF Exempt = "inRun" THEN TRUE ELSE edge \/ ~imports

Init ==
  /\ edge \in BOOLEAN
  /\ imports \in BOOLEAN
  /\ p = "pending"
  /\ c = "pending"
  /\ export = "old"
  /\ held = "old"

ProducerCheck ==
  /\ p = "pending"
  /\ IF held # "none" /\ ~Exempts
       THEN /\ p' = "refused"
            /\ UNCHANGED export
       ELSE /\ p' = "done"
            /\ export' = "new"
  /\ UNCHANGED <<edge, imports, c, held>>

ConsumerDeploy ==
  /\ c = "pending"
  /\ edge => p = "done"
  /\ c' = "done"
  /\ held' = IF imports THEN export ELSE "none"
  /\ UNCHANGED <<edge, imports, p, export>>

ConsumerCancelled ==
  /\ c = "pending"
  /\ edge /\ p = "refused"
  /\ c' = "cancelled"
  /\ UNCHANGED <<edge, imports, p, export, held>>

Done == p # "pending" /\ c # "pending"

Next == ProducerCheck \/ ConsumerDeploy \/ ConsumerCancelled \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(ProducerCheck \/ ConsumerDeploy \/ ConsumerCancelled)

TypeOK ==
  /\ edge \in BOOLEAN /\ imports \in BOOLEAN
  /\ p \in {"pending", "done", "refused"}
  /\ c \in {"pending", "done", "cancelled"}
  /\ export \in {"old", "new"}
  /\ held \in {"none", "old", "new"}

\* When the run ends, C never holds a value P no longer exports.
NoStaleImport == Done => ~(export = "new" /\ held = "old")

\* P is refused only over a consumer that may read the old value.
NoNeedlessRefusal == p = "refused" => (imports /\ ~edge)
================================================================================
