------------------------- MODULE CdkdOutputPreview -------------------------
(* #9926, #9939. A resource-free dry run compares one output Item and an independent
   sibling with their last record. The old Alias belonged to Item or to Prior
   before a rename. All export names here are intrinsic, and no two outputs
   compete for a key. Values abstract to equality after masking.

   src/deployment/deploy-engine/outputs/resolve.ts
   src/deployment/deploy-engine/deploy-flow/no-change.ts
   src/deployment/deploy-engine/outputs/settle.ts
   src/deployment/no-change-outputs-merge.ts

   resolve.ts#resolveOutputs evaluates Value before Export.Name. A producer
   in this run leaves Value unknown, and Name too when Name reads it. With a
   matching skipped-output digest, an unprobed dynamic reference in Name alone
   can fail the whole output. no-change.ts#describeOutputChanges then counts
   only what holds for every Value and Name the deploy may resolve, and never
   Item itself. A published name may also be refused, for a secret that an
   unresolved output reads. The old preview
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
  /\ source \in {"known", "producer", "producerBoth", "skippedName"}
  /\ prior \in {"absent", "same", "renamed"}
  /\ wanted \in {"Alias", "Fresh", "Item", "none"}
  /\ different \in BOOLEAN
  /\ sibling \in {"same", "added", "changed", "removed", "exported"}
  /\ source \in {"skippedName", "producerBoth"} => wanted # "none"
  /\ CASE Witness = "alias" -> source = "producer" /\ prior = "renamed"
                                /\ wanted = "Alias" /\ sibling = "same"
       [] Witness = "name" -> source = "skippedName" /\ prior = "absent" /\ sibling = "same"
       [] Witness = "sibling" -> source = "producer" /\ prior = "absent"
                                  /\ wanted = "none" /\ sibling = "changed"
       [] OTHER -> TRUE
  /\ valueOK = FALSE /\ nameOK = FALSE /\ shown = {} /\ verdict = "pending"

ResolveValue ==
  /\ pc = "value" /\ pc' = "name"
  /\ valueOK' = (source \notin {"producer", "producerBoth"})
  /\ UNCHANGED <<nameOK, shown, verdict>>

ResolveName ==
  /\ pc = "name" /\ pc' = "report"
  /\ nameOK' = (source \notin {"skippedName", "producerBoth"})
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

\* An "exported" sibling newly publishes its recorded key under its own name.
Other == CASE sibling = "same" -> {}
           [] sibling = "exported" -> {<<"export+", "Other">>}
           [] OTHER -> {<<sibling, "Other">>}
Complete == LET keys == {"Item"} \cup Names
            IN Delta(keys, Names, IF different THEN keys ELSE {}) \cup Other

\* What no-change.ts#describeOutputChanges can rule in without knowing Item.
MayName(key) == ~nameOK \/ key \in Names
Partial ==
     {<<"removed", key>> : key \in {k \in OldKeys \ {"Item"} : ~MayName(k)}}
  \cup {<<"export-", name>> : name \in {n \in OldNames : ~MayName(n)}}
  \cup (IF sibling = "exported" \/ (sibling = "removed" /\ MayName("Other")) THEN {} ELSE Other)

\* The "sibling" witness withholds every count while anything is unresolved.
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
  /\ shown' = CASE Witness \in {"alias", "name"} -> OldPreview
                [] valueOK /\ nameOK -> Complete
                [] Witness = "sibling" -> {}
                [] OTHER -> Partial
  /\ verdict' = IF ~valueOK \/ ~nameOK THEN "incomplete"
                ELSE IF Counts(shown') = <<>> THEN "clean" ELSE "changes"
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
       Cardinality(Names \ OldNames) + plus("exported"), Cardinality(OldNames \ Names)>>

NoFalseClean ==
  pc = "done" => verdict = (IF source # "known" THEN "incomplete"
                            ELSE IF Expected = <<0,0,0,0,0>> THEN "clean" ELSE "changes")

\* Every end the deploy may reach: an unknown Name is any name, a known one may be refused.
Ends ==
  LET names == IF source = "producer" THEN {Names, {}}
               ELSE {{}} \cup {{n} : n \in {"Alias", "Fresh", "Item", "Prior"}
                                   \cup (IF sibling = "removed" THEN {"Other"} ELSE {})}
      end(n, edited, refused) ==
        \* Other was recorded, so an alias taking its key adds none.
        (Delta({"Item"} \cup n, n, edited) \ {<<"added", "Other">>})
          \cup (IF (sibling = "exported" /\ refused) \/ (sibling = "removed" /\ "Other" \in n)
                 THEN {} ELSE Other)
  IN {end(n, edited, refused) \ ({"added", "changed"} \X {"Item"}) :
        n \in names, edited \in SUBSET {"Item", "Alias"}, refused \in BOOLEAN}
Certain == {pair \in UNION Ends : \A end \in Ends : pair \in end}

NoSpeculation ==
  pc = "done" /\ source # "known" => shown \subseteq Certain

\* The partial counts also miss nothing that is certain.
ConfirmedShown ==
  pc = "done" /\ source # "known" => Certain \subseteq shown

KnownChanges ==
  pc = "done" /\ source = "known" =>
    Counts(shown) = (IF Expected = <<0,0,0,0,0>> THEN <<>> ELSE Expected)
=============================================================================
