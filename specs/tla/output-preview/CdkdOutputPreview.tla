------------------------- MODULE CdkdOutputPreview -------------------------
(* #9926. A resource-free dry run compares one output Item and an independent
   sibling with their last record. The old Alias belonged to Item or to Prior
   before a rename. All export names here are intrinsic, and no two outputs
   compete for a key. Values abstract to equality after masking.

   src/deployment/deploy-engine/outputs/resolve.ts
   src/deployment/deploy-engine/deploy-flow/no-change.ts
   src/deployment/deploy-engine/outputs/settle.ts
   src/deployment/no-change-outputs-merge.ts

   resolve.ts#resolveOutputs evaluates Value before Export.Name. A producer
   in this run leaves Value unknown. With a matching skipped-output digest,
   an unprobed dynamic reference in Name alone can fail the whole output.
   no-change.ts#deployWithoutChanges withholds both totals until the
   entire stack resolves. The old preview
   reused settle.ts#settleOutputsMerge and, on a value failure, the decision
   of no-change-outputs-merge.ts#mergeNoChangeOutputs to keep the entire
   record when Item already existed with an intrinsic export declaration. *)
EXTENDS Naturals, FiniteSets

CONSTANT Witness
ASSUME Witness \in {"fixed", "alias", "name", "sibling"}

VARIABLES pc, source, prior, wanted, different, sibling, valueOK, nameOK, shown, verdict
vars == <<pc, source, prior, wanted, different, sibling, valueOK, nameOK, shown, verdict>>

Init ==
  /\ pc = "value"
  /\ source \in {"known", "producer", "skippedName"}
  /\ prior \in {"absent", "same", "renamed"}
  /\ wanted \in {"Alias", "Fresh", "Item", "none"}
  /\ different \in BOOLEAN
  /\ sibling \in {"same", "added", "changed", "removed"}
  /\ source = "skippedName" => wanted # "none"
  /\ CASE Witness = "alias" -> source = "producer" /\ prior = "renamed"
                                /\ wanted = "Alias" /\ sibling = "same"
       [] Witness = "name" -> source = "skippedName" /\ prior = "absent" /\ sibling = "same"
       [] Witness = "sibling" -> source = "producer" /\ prior = "absent"
                                  /\ wanted = "none" /\ sibling = "changed"
       [] OTHER -> TRUE
  /\ valueOK = FALSE /\ nameOK = FALSE /\ shown = <<>> /\ verdict = "pending"

ResolveValue ==
  /\ pc = "value" /\ pc' = "name"
  /\ valueOK' = (source # "producer")
  /\ UNCHANGED <<nameOK, shown, verdict>>

ResolveName ==
  /\ pc = "name" /\ pc' = "report"
  /\ nameOK' = (valueOK /\ source # "skippedName")
  /\ UNCHANGED <<valueOK, shown, verdict>>

OldNames == IF prior = "absent" THEN {} ELSE {"Alias"}
OldKeys == CASE prior = "same" -> {"Item", "Alias"}
             [] prior = "renamed" -> {"Prior", "Alias"}
             [] OTHER -> {}
Names == IF wanted = "none" THEN {} ELSE {wanted}

Delta(keys, names, edited) ==
     ({"added"} \X (keys \ OldKeys))
  \cup ({"changed"} \X (keys \cap OldKeys \cap edited))
  \cup ({"removed"} \X (OldKeys \ keys))
  \cup ({"export+"} \X (names \ OldNames))
  \cup ({"export-"} \X (OldNames \ names))

Other == IF sibling = "same" THEN {} ELSE {<<sibling, "Other">>}
Complete == LET keys == {"Item"} \cup Names
            IN Delta(keys, Names, IF different THEN keys ELSE {}) \cup Other

OldPreview ==
  IF ~valueOK THEN
    IF prior = "same" /\ wanted # "none" THEN {}
    ELSE Delta(OldKeys \cap {"Item"}, {}, {}) \cup Other
  ELSE
    IF ~nameOK THEN Delta({"Item"} \cup OldNames, OldNames,
                          IF different THEN {"Item"} ELSE {}) \cup Other
    ELSE Complete

\* An empty tuple means no count line, distinct from a line of five zeroes.
Counts(delta) ==
  LET n(kind) == Cardinality({pair \in delta : pair[1] = kind})
  IN IF delta = {} THEN <<>>
     ELSE <<n("added"), n("changed"), n("removed"), n("export+"), n("export-")>>

Report ==
  /\ pc = "report" /\ pc' = "done"
  /\ shown' = IF Witness # "fixed" THEN Counts(OldPreview)
              ELSE IF valueOK /\ nameOK THEN Counts(Complete) ELSE <<>>
  /\ verdict' = IF ~valueOK \/ ~nameOK THEN "incomplete"
                ELSE IF shown' = <<>> THEN "clean" ELSE "changes"
  /\ UNCHANGED <<valueOK, nameOK>>

Next ==
  /\ ResolveValue \/ ResolveName \/ Report
  /\ UNCHANGED <<source, prior, wanted, different, sibling>>

Spec == Init /\ [][Next]_vars

Expected ==
  LET keys == {"Item"} \cup Names
      plus(kind) == IF sibling = kind THEN 1 ELSE 0
  IN <<Cardinality(keys \ OldKeys) + plus("added"),
       (IF different THEN Cardinality(keys \cap OldKeys) ELSE 0) + plus("changed"),
       Cardinality(OldKeys \ keys) + plus("removed"),
       Cardinality(Names \ OldNames), Cardinality(OldNames \ Names)>>

NoFalseClean ==
  pc = "done" => verdict = (IF source # "known" THEN "incomplete"
                            ELSE IF Expected = <<0,0,0,0,0>> THEN "clean" ELSE "changes")

NoSpeculation ==
  pc = "done" /\ source # "known" => shown = <<>>

KnownChanges ==
  pc = "done" /\ source = "known" => shown = (IF Expected = <<0,0,0,0,0>> THEN <<>> ELSE Expected)
=============================================================================
