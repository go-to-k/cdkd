----------------------- MODULE CdkdExportIndexRemoval -----------------------
(* #9202. Fn::ImportValue trusts an entry of the exports index without reading
   its producer. `state orphan` and `export` deleted the producer's record and
   left its entry, so a consumer kept getting the old value, silently, after
   CloudFormation moved the export.

   Cited files:
     src/state/stack-record-removal.ts
     src/state/export-index-store.ts
     src/deployment/intrinsic-resolver/cross-stack/import-value.ts

   One removal and Consumers imports of one export, each in its own process.
   First drops the entry before the record, Again after it. Fail lets a write
   of the index fail: the last one failing prints a warning (warned). Crash
   lets the removal be killed between two steps.
   An import that finds no entry reads the record (Scan) and writes the entry
   back (Patch). Guard refuses that write when the file changed since the
   import loaded it (the ETag, and the store's load count each import takes
   before its scan, so two imports of one process are two consumers here). Rewrite makes
   Again write the file even with nothing to drop, so the ETag changes.
   Known limit, witness K-overlap: a removal killed after it deleted the
   record, while an import holds what it read. No order of writes closes it;
   `state orphan` of the stack does.
   rec = FALSE also stands for a record a failed destroy keeps with its
   outputs emptied. One index file: Rewrite applies to the files that held an
   entry and to the stack's own region's.
   Not modeled: an import through another region's file, and a missing index
   file, which the import rebuilds from records. *)
EXTENDS Naturals

CONSTANTS Consumers, First, Again, Rewrite, Guard, Crash, Fail
VARIABLES rec, idx, etag, warned, rpc, cpc, seen
vars == <<rec, idx, etag, warned, rpc, cpc, seen>>

Init == /\ rec = TRUE
        /\ idx \in BOOLEAN
        /\ etag = 0
        /\ warned = FALSE
        /\ rpc = "first"
        /\ cpc = [c \in Consumers |-> "load"]
        /\ seen = [c \in Consumers |-> 0]

Drop(rewrite) == IF idx \/ rewrite
                   THEN idx' = FALSE /\ etag' = etag + 1
                   ELSE UNCHANGED <<idx, etag>>

RFirst == /\ rpc = "first"
          /\ rpc' = "delete"
          /\ \/ (IF First THEN Drop(FALSE) ELSE UNCHANGED <<idx, etag>>)
             \/ Fail /\ UNCHANGED <<idx, etag>>
          /\ UNCHANGED <<rec, warned, cpc, seen>>
RDelete == /\ rpc = "delete"
           /\ rec' = FALSE
           /\ rpc' = "again"
           /\ UNCHANGED <<idx, etag, warned, cpc, seen>>
RAgain == /\ rpc = "again"
          /\ rpc' = "done"
          /\ \/ (IF Again THEN Drop(Rewrite) ELSE UNCHANGED <<idx, etag>>) /\ UNCHANGED warned
             \/ Fail /\ warned' = TRUE /\ UNCHANGED <<idx, etag>>
          /\ UNCHANGED <<rec, cpc, seen>>
RCrash == /\ Crash
          /\ rpc \in {"delete", "again"}
          /\ rpc' = "dead"
          /\ UNCHANGED <<rec, idx, etag, warned, cpc, seen>>

Load(c) == /\ cpc[c] = "load"
           /\ cpc' = [cpc EXCEPT ![c] = IF idx THEN "end" ELSE "scan"]
           /\ seen' = [seen EXCEPT ![c] = etag]
           /\ UNCHANGED <<rec, idx, etag, warned, rpc>>
Scan(c) == /\ cpc[c] = "scan"
           /\ cpc' = [cpc EXCEPT ![c] = IF rec THEN "patch" ELSE "end"]
           /\ UNCHANGED <<rec, idx, etag, warned, rpc, seen>>
Patch(c) == /\ cpc[c] = "patch"
            /\ cpc' = [cpc EXCEPT ![c] = "end"]
            /\ IF Guard /\ etag # seen[c]
                 THEN UNCHANGED <<idx, etag>>
                 ELSE idx' = TRUE /\ etag' = etag + 1
            /\ UNCHANGED <<rec, warned, rpc, seen>>

Finished == rpc \in {"done", "dead"} /\ \A c \in Consumers : cpc[c] = "end"
Next == \/ RFirst \/ RDelete \/ RAgain \/ RCrash
        \/ \E c \in Consumers : Load(c) \/ Scan(c) \/ Patch(c)
        \/ Finished /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars

TypeOK == /\ rec \in BOOLEAN /\ idx \in BOOLEAN /\ warned \in BOOLEAN
          /\ etag \in Nat
          /\ rpc \in {"first", "delete", "again", "done", "dead"}
          /\ \A c \in Consumers : cpc[c] \in {"load", "scan", "patch", "end"}
\* What the next import reads once everything has ended.
NoSilentStaleEntry == Finished /\ ~rec => ~idx \/ warned
=============================================================================
