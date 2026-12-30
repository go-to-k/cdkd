----------------------- MODULE CdkdEvidenceTombstone -----------------------
(* `cdkd rollback` over a journal whose older segment holds T's saved re-create
   link A -> R, while a newer segment holds X's op on R (X reused the id).
   #9741: removing X's op must void the link, else an older CREATE delete or
   replacement reversal of T acts on X's R.  Before the fix the void deleted
   the link: a write whose outcome is unknown (a PUT that lands but throws),
   a later save resending the run's link, or a cdkd that drops an unknown
   field could bring it back.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/state/reused-copy-ids.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/types/rollback-journal.ts
     src/deployment/rollback-executor/named-before.ts
     src/deployment/rollback-executor/revision-readers.ts

   The fix, one flag each:
     Tombstone  -- the void is a grow-only entry the journal keeps
                   (`voidedCopies`), added in the PUT that removes X's op
                   (rollback-journal.ts `keepLeavingKeys`, reused-copy-ids.ts
                   `addTombstones`).
     Choke      -- every PUT goes through `putJournal`, which strips a link
                   to a tombstoned id (rollback-journal.ts `putJournal`).
     Seed       -- a load strips every link the set voids and seeds it into
                   the run's names (reused-copy-ids.ts `applyTombstones`,
                   named-before.ts `loadSegmentNames`).
     Bump       -- the journal is written as version 2 while the set is
                   non-empty, which a cdkd that reads only 1 refuses
                   (types/rollback-journal.ts `TOMBSTONED_JOURNAL_VERSION`).
     Distrust   -- after a journal write throws, the run trusts no carried
                   link (revision-readers.ts `distrustCarried`).
   Choke and Seed each stop a resent link here; a prefix needs both off. *)
EXTENDS TLC

CONSTANTS Tombstone, Choke, Seed, Bump, Distrust

VARIABLES jLink, jTomb, jVer, voided, mem, distrust, phase, acted, written

vars == <<jLink, jTomb, jVer, voided, mem, distrust, phase, acted, written>>

TypeOK ==
  /\ jLink \in BOOLEAN /\ jTomb \in BOOLEAN /\ jVer \in {1, 2}
  /\ voided \in BOOLEAN /\ mem \in BOOLEAN /\ distrust \in BOOLEAN
  /\ phase \in {"run", "rerun", "done"} /\ acted \in BOOLEAN /\ written \in BOOLEAN

Init ==
  /\ jLink = TRUE /\ jTomb = FALSE /\ jVer = 1
  /\ voided = FALSE /\ mem = TRUE /\ distrust = FALSE
  /\ phase = "run" /\ acted = FALSE /\ written = FALSE

(* The PUT that removes X's op.  It lands either way; `ok` says whether the
   caller learns so. *)
RemoveX ==
  /\ phase = "run" /\ ~voided
  /\ \E ok \in BOOLEAN :
       /\ voided' = TRUE
       /\ jLink' = FALSE
       /\ jTomb' = Tombstone
       /\ jVer' = IF Tombstone /\ Bump THEN 2 ELSE 1
       /\ written' = Tombstone
       /\ mem' = (mem /\ ~ok)
       /\ distrust' = (distrust \/ (~ok /\ Distrust))
  /\ UNCHANGED <<phase, acted>>

(* A later save of the run's evidence resends the link it holds; `putJournal`
   strips a link to a tombstoned id. *)
Save ==
  /\ phase = "run" /\ mem
  /\ jLink' = ((jLink \/ mem) /\ ~(Choke /\ jTomb))
  /\ UNCHANGED <<jTomb, jVer, voided, mem, distrust, phase, acted, written>>

(* A cdkd from before the set rewrites the journal, dropping the field it does
   not know -- unless the version refuses it. *)
OldWriter ==
  /\ phase # "done"
  /\ jVer = 1
  /\ jTomb' = FALSE /\ jVer' = 1
  /\ UNCHANGED <<jLink, voided, mem, distrust, phase, acted, written>>

(* T's older op acts on R through the link the run trusts. *)
Act ==
  /\ phase \in {"run", "rerun"} /\ voided /\ mem /\ ~distrust /\ ~acted
  /\ acted' = TRUE
  /\ UNCHANGED <<jLink, jTomb, jVer, voided, mem, distrust, phase, written>>

Rerun ==
  /\ phase = "run"
  /\ phase' = "rerun"
  /\ mem' = (jLink /\ ~(Seed /\ jTomb))
  /\ distrust' = FALSE
  /\ UNCHANGED <<jLink, jTomb, jVer, voided, acted, written>>

Finish ==
  /\ phase = "rerun" /\ phase' = "done"
  /\ UNCHANGED <<jLink, jTomb, jVer, voided, mem, distrust, acted, written>>

Next == RemoveX \/ Save \/ OldWriter \/ Act \/ Rerun \/ Finish
        \/ (phase = "done" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Rerun) /\ WF_vars(Finish)

(* No op of T acts on an id X's removed op justified. *)
NoActOnReused == ~acted

(* A tombstone, once written, stays while the journal exists. *)
GrowOnly == written => jTomb

Finishes == <>(phase = "done")
=============================================================================
