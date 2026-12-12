--------------------------- MODULE CdkdParentSlot ---------------------------
(* A replacement of a parent-slot record (go-to-k/cdkd#8076): the AWS object
   of an `AWS::EC2::VPCDHCPOptionsAssociation` is the VPC's ONE DHCP options
   slot, and its Cloud Control identifier `<DhcpOptionsId>|<VpcId>` names the
   value in it.  A replacement (a new DhcpOptionsId) creates the new record
   under a NEW identifier that overwrites the same slot.  Cloud Control's
   delete of either identifier resets the slot to `default` whatever it holds,
   and its read of the old identifier answers while the slot holds the new
   value (measured, #8076).  cdkd deleted the old record after the create, so
   the VPC ended on `default`; a rollback deleted the new record and re-adopted
   the old one, so the VPC ended on `default` again.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/parent-slot.ts
     src/provisioning/cloud-control/delete.ts
     src/deployment/rollback-executor/replaced-survivor.ts

   Code map:
     Del        delete.ts: readParentSlot before DeleteResource; a slot
                holding another value is left as it is (FixDelete), else the
                handler resets it (the AWS trait)
     Probe      replaced-survivor.ts readExistence: parentSlotMoved answers
                'gone' for a slot holding another value (FixProbe); before
                the fix the answered read was 'exists'.  A slot read that
                fails (`unread`, chosen per run) is 'slot-unread', which
                replay-reverse-replacement.ts refuses: nothing is sent and
                the journal is kept (RbRefuse); so is an unanswered read
                of the old record on a deferred op.  Not modelled: a delete
                whose own slot read fails refuses before sending anything
                (pinned by parent-slot-pbt-8076.test.ts)
     RbReadopt  replay-reverse-replacement.ts: an old record that exists is
                re-adopted, and the new one deleted
     RbRecreate replay-reverse-replacement.ts: an old record that is gone (or
                whose delete the deploy sent) is re-created, which writes its
                value to the slot; the new one is deleted first only for a
                delete-first replacement (`oldDeletedBeforeCreate`)

   Forward orders (`order`): create-first (`cf`, the default: the old
   record's delete waits for the deploy's cleanup) and delete-first (`df`).
   A failed create-first deploy may or may not have sent the old delete
   (`sent`), which decides whether the rollback probes the old record. *)
EXTENDS Naturals

CONSTANTS FixDelete, FixProbe

VARIABLES slot, rec, phase, order, sent, outcome, unread

vars == <<slot, rec, phase, order, sent, outcome, unread>>

Values == {"old", "new", "default"}

\* What a Cloud Control delete of the record holding `x` leaves in a slot holding `s`.
Del(s, x) == IF FixDelete THEN (IF s = x THEN "default" ELSE s) ELSE "default"

Init ==
  /\ slot = "old" /\ rec = "old" /\ phase = "start"
  /\ order \in {"cf", "df"} /\ sent = FALSE /\ outcome = "none"
  /\ unread \in BOOLEAN

CreateFirst ==
  /\ phase = "start" /\ order = "cf"
  /\ slot' = "new" /\ rec' = "new" /\ phase' = "fwd"
  /\ UNCHANGED <<order, sent, outcome, unread>>

DeleteFirst ==
  /\ phase = "start" /\ order = "df"
  /\ slot' = Del(slot, "old") /\ sent' = TRUE /\ phase' = "dfCreate"
  /\ UNCHANGED <<rec, order, outcome, unread>>

DfCreate ==
  /\ phase = "dfCreate"
  /\ slot' = "new" /\ rec' = "new" /\ phase' = "fwd"
  /\ UNCHANGED <<order, sent, outcome, unread>>

\* The deploy succeeds: a create-first replacement deletes the old record in cleanup.
Succeed ==
  /\ phase = "fwd"
  /\ slot' = IF order = "cf" THEN Del(slot, "old") ELSE slot
  /\ phase' = "done" /\ outcome' = "ok"
  /\ UNCHANGED <<rec, order, sent, unread>>

\* The deploy fails after the replacement; a create-first one may have sent the old delete.
Fail ==
  /\ phase = "fwd"
  /\ \/ /\ order = "cf" /\ sent' \in BOOLEAN
        /\ slot' = IF sent' THEN Del(slot, "old") ELSE slot
     \/ /\ order = "df" /\ UNCHANGED <<sent, slot>>
  /\ phase' = "rb"
  /\ UNCHANGED <<rec, order, outcome, unread>>

\* The rollback's probe of the old record, read only when its delete was not sent.
\* With FixProbe, a slot read that fails refuses the op (`Refused`).
Refused == FixProbe /\ unread
OldExists == IF FixProbe THEN slot = "old" ELSE TRUE

RbRefuse ==
  /\ phase = "rb" /\ ~sent /\ Refused
  /\ phase' = "done" /\ outcome' = "refused"
  /\ UNCHANGED <<slot, rec, order, sent, unread>>

RbReadopt ==
  /\ phase = "rb" /\ ~sent /\ ~Refused /\ OldExists
  /\ rec' = "old" /\ slot' = Del(slot, "new")
  /\ phase' = "done" /\ outcome' = "rb"
  /\ UNCHANGED <<order, sent, unread>>

RbRecreate ==
  /\ phase = "rb" /\ (sent \/ (~Refused /\ ~OldExists))
  /\ rec' = "old"
  /\ slot' = IF order = "df" THEN "old" ELSE Del("old", "new")
  /\ phase' = "done" /\ outcome' = "rb"
  /\ UNCHANGED <<order, sent, unread>>

Done == phase = "done" /\ UNCHANGED vars

Next == CreateFirst \/ DeleteFirst \/ DfCreate \/ Succeed \/ Fail \/ RbRefuse \/ RbReadopt
        \/ RbRecreate \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ slot \in Values /\ rec \in {"old", "new"}
  /\ phase \in {"start", "dfCreate", "fwd", "rb", "done"}
  /\ order \in {"cf", "df"} /\ sent \in BOOLEAN /\ outcome \in {"none", "ok", "rb", "refused"}
  /\ unread \in BOOLEAN

\* State names the value AWS holds once the deploy or its rollback ends.
StateMatchesSlot == phase = "done" => slot = rec
\* A deploy keeps the new value; its rollback puts the old one back; a refused
\* op leaves both on the new value, its journal kept for a re-run.
Converges ==
  phase = "done" => rec = IF outcome \in {"ok", "refused"} THEN "new" ELSE "old"
=============================================================================
