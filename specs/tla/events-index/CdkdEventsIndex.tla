--------------------------- MODULE CdkdEventsIndex ---------------------------
(* #9293. `cdkd events`, `cdkd diagnose` and the history readers list a stack's
   runs. A run writes its event file as it goes and adds itself to index.json
   only when it finishes, so a run killed before then has a file and no index
   entry. The reader answered from the index whenever it could read one, and
   the killed run went unlisted.

   Cited files:
     src/state/deployment-events-store.ts

   Runs one after another (a stack's lock serializes them). Each one writes its
   file on its first flush, then finishes or is killed, before or after that
   flush. Finishing keeps the newest Max runs in the index and deletes the
   files older than the oldest of them. LoseIndex lets the index go missing or
   unreadable; the next finish rebuilds it from that run alone.
   Union is the fix: the reader adds every file the index does not name.
   Not modeled: a reader running while a run is between its flush and its
   index write (it lists that run as unfinished, which is what it is), and a
   failed listing of the run files, where the reader answers from the index
   alone. *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxRuns, Max, Union, LoseIndex
VARIABLES n, pc, files, idx, idxOk
vars == <<n, pc, files, idx, idxOk>>

Min(S) == CHOOSE m \in S : \A x \in S : m <= x
RECURSIVE Newest(_)
Newest(S) == IF Cardinality(S) <= Max THEN S ELSE Newest(S \ {Min(S)})

Init == /\ n = 0
        /\ pc = "idle"
        /\ files = {}
        /\ idx = {}
        /\ idxOk = FALSE

Begin == /\ pc = "idle" /\ n < MaxRuns
         /\ n' = n + 1 /\ pc' = "started"
         /\ UNCHANGED <<files, idx, idxOk>>
Flush == /\ pc = "started"
         /\ files' = files \cup {n} /\ pc' = "flushed"
         /\ UNCHANGED <<n, idx, idxOk>>
Finish == LET kept == Newest((IF idxOk THEN idx ELSE {}) \cup {n})
          IN /\ pc = "flushed"
             /\ idx' = kept /\ idxOk' = TRUE /\ pc' = "idle"
             /\ files' = IF Cardinality(kept) >= Max
                           THEN {f \in files : f >= Min(kept)} ELSE files
             /\ UNCHANGED n
Kill == /\ pc \in {"started", "flushed"}
        /\ pc' = "idle"
        /\ UNCHANGED <<n, files, idx, idxOk>>
Lose == /\ LoseIndex /\ idxOk
        /\ idxOk' = FALSE
        /\ UNCHANGED <<n, pc, files, idx>>

Next == Begin \/ Flush \/ Finish \/ Kill \/ Lose
        \/ (pc = "idle" /\ n = MaxRuns /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

Listed == IF idxOk THEN (IF Union THEN idx \cup files ELSE idx) ELSE files

TypeOK == /\ n \in 0..MaxRuns
          /\ pc \in {"idle", "started", "flushed"}
          /\ files \subseteq 1..MaxRuns /\ idx \subseteq 1..MaxRuns
          /\ idxOk \in BOOLEAN
\* Every run whose file is stored is listed, and nothing else is.
EveryRunListed == Listed = files
=============================================================================
