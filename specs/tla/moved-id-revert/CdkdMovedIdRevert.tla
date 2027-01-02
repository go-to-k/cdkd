------------------------- MODULE CdkdMovedIdRevert -------------------------
(* go-to-k/cdkd#9713. A custom resource whose handler answers an `Update` with
   a new physical id has made a new object; the old one waits for its
   `Delete` until the deploy succeeds. When the deploy fails, the rollback
   goes back to the old object. #6120 sent the new id an `Update` with the
   old properties and took the id it answered. A handler that makes an object
   on every call answers a third id: the original stays listed for its
   `Delete`, and the next deploy sends it.

   CloudFormation calls no handler here: it takes the old id back and sends
   the new id its `Delete` (measured on #9713, us-east-1).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/replay-moved-id-readopt.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/deploy-engine/stamp-before-cleanup.ts

   Code map:
     FailDeploy   the handler's `Update` made a new object, or answered an
                  id it had answered before (`ReuseDeploy`), and a later
                  resource failed; under `--no-rollback` such deploys stack.
     Rollback     one journal segment, newest first. Readopt = TRUE:
                  `replayMovedIdReadopt` points the record at the segment's
                  old id. FALSE: the `Update` #6120 sent, whose new object
                  the record takes. Either way `queueMovedIdCleanup` sends the
                  id the record left its `Delete`, and a save drops the listed
                  row the record names again. HoldOlder = TRUE:
                  `olderSegmentRestores` keeps an id an older segment goes
                  back to, listed. An object has no settings here: a copy
                  answered again with others is sent the old ones
                  (`movedOffIdWasReused`), which the unit tests cover.
     GoodDeploy   a deploy that succeeds: every listed copy gets its `Delete`,
                  and the journal is cleared. With a change, the handler makes
                  a new object first and the old one goes too.
     KilledCleanup  a deploy that changed nothing here, killed after its
                  Deletes and before its last save. StampFirst = TRUE:
                  `stampsJournalBeforeCleanup` had state name the journal's
                  segments superseded first, so no rollback replays them. The
                  segment this deploy journals before its own credentials
                  expire is expiry-checkpoint/CdkdExpiryCheckpoint.tla's. *)
EXTENDS Naturals, Sequences

CONSTANTS Readopt, HoldOlder, StampFirst, MaxObjects

VARIABLES made, live, rec, listed, journal, committed
vars == <<made, live, rec, listed, journal, committed>>

Init ==
  /\ made = 1
  /\ live = {1}
  /\ rec = 1
  /\ listed = {}
  /\ journal = <<>>
  /\ committed = 1

FailDeploy ==
  /\ made < MaxObjects
  /\ made' = made + 1
  /\ live' = live \cup {made'}
  /\ journal' = <<rec>> \o journal
  /\ listed' = listed \cup {rec}
  /\ rec' = made'
  /\ UNCHANGED committed

ReuseDeploy ==
  /\ Len(journal) < MaxObjects
  /\ \E o \in (1..made) \ {rec} :
       /\ rec' = o
       /\ live' = live \cup {o}
       /\ listed' = (listed \cup {rec}) \ {o}
  /\ journal' = <<rec>> \o journal
  /\ UNCHANGED <<made, committed>>

Held == HoldOlder /\ \E i \in 2..Len(journal) : journal[i] = rec

Left == IF Held THEN {} ELSE {rec}

Rollback ==
  /\ journal /= <<>>
  /\ IF Readopt
       THEN /\ rec' = Head(journal)
            /\ live' = live \ Left
            /\ UNCHANGED made
       ELSE /\ made < MaxObjects
            /\ made' = made + 1
            /\ rec' = made'
            /\ live' = (live \cup {made'}) \ Left
  /\ listed' = (listed \cup (IF Held THEN {rec} ELSE {})) \ {rec'}
  /\ journal' = Tail(journal)
  /\ UNCHANGED committed

GoodDeploy(change) ==
  /\ change => made < MaxObjects
  /\ made' = IF change THEN made + 1 ELSE made
  /\ rec' = IF change THEN made' ELSE rec
  /\ live' = (live \cup {rec'}) \ (listed \cup (IF change THEN {rec} ELSE {}))
  /\ listed' = {}
  /\ journal' = <<>>
  /\ committed' = rec'

KilledCleanup ==
  /\ listed /= {}
  /\ live' = live \ listed
  /\ journal' = IF StampFirst THEN <<>> ELSE journal
  /\ committed' = IF StampFirst THEN rec ELSE committed
  /\ UNCHANGED <<made, rec, listed>>

Next == FailDeploy \/ ReuseDeploy \/ Rollback \/ KilledCleanup \/ \E change \in BOOLEAN : GoodDeploy(change)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ made \in 1..MaxObjects
  /\ live \subseteq 1..MaxObjects
  /\ rec \in 1..MaxObjects
  /\ listed \subseteq 1..MaxObjects
  /\ committed \in 1..MaxObjects

\* Once every failed deploy is rolled back, the record names the object the
\* last good deploy recorded: the next deploy has nothing of it to delete.
CommittedStays == journal = <<>> => rec = committed

\* No object is live that neither the record nor a listed row names.
NoUntrackedCopy == live \subseteq ({rec} \cup listed)

\* The record never names a deleted object.
RecordLive == rec \in live
============================================================================
