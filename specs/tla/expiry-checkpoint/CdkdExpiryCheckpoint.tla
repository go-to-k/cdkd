------------------------ MODULE CdkdExpiryCheckpoint ------------------------
(* A deploy whose temporary credentials expire while AWS runs creates it has
   accepted (go-to-k/cdkd#9977).  Nothing can be saved afterwards: the state,
   the rollback journal and the rollback itself all need the expired session.
   So the creates in progress are journaled while the session still works, and
   the next deploy takes the unrecorded ones back or deletes them.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/execute/expiry-checkpoint.ts
     src/deployment/deploy-engine/execute/journal-checkpoint.ts
     src/deployment/deploy-engine/rollback/journal-write.ts
     src/deployment/deploy-engine/stamp-before-cleanup.ts

   Code map:
     Look      expiry-checkpoint.ts#ExpiryCheckpointer its write, once the
               session has less than its lead left (Checkpoints); it writes
               only when a create has started that the last one lacks
     End       the deploy fails while the session works: its own last segment
               replaces the checkpoint
               (journal-checkpoint.ts#isCheckpointSegment, Replaces)
     Succeed   every record is saved: the checkpoint is dropped before the
               cleanup (journal-write.ts#dropJournalCheckpoint, DropFirst);
               where the drop fails, a state save names it superseded first
               (stamp-before-cleanup.ts#stampsJournalBeforeCleanup)
     Clean     the cleanup deletes old copies, and the deploy may be killed or
               its session end right after (phase "cleaned")
     Expire    AWS refuses the session from here on
     Next      a later deploy deletes what the journal names, unless a record
               holds it (RecordCheck); a Cloud Control create proven to be this
               request's is taken over instead, which deletes less

   Per create: idle, flight (AWS accepted it, its id or request token is
   known), recorded (its state save landed).

   Limits (not modelled): a create AWS accepts after the last look and that is
   still in progress at the expiry (fresh; the deploy names it and prints the
   import command); a session that tells no expiration, which is looked at from
   ten minutes on, and whose checkpoint is not written again for operations
   that only finished; a checkpoint write that fails (tried again until the
   expiry); the lock the expired deploy leaves. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Creates, Checkpoints, Replaces, RecordCheck, DropFirst

VARIABLES st, near, looked, fresh, journal, checkpoint, phase, deleted, stamped

vars == <<st, near, looked, fresh, journal, checkpoint, phase, deleted, stamped>>

InFlight == {c \in Creates : st[c] = "flight"}
Recorded == {c \in Creates : st[c] = "recorded"}

Init ==
  /\ st = [c \in Creates |-> "idle"] /\ near = FALSE /\ looked = FALSE
  /\ fresh = {} /\ journal = {} /\ checkpoint = {}
  /\ phase = "run" /\ deleted = {} /\ stamped = FALSE

Send(c) ==
  /\ phase = "run" /\ st[c] = "idle"
  /\ st' = [st EXCEPT ![c] = "flight"] /\ fresh' = fresh \cup {c}
  /\ UNCHANGED <<near, looked, journal, checkpoint, phase, deleted, stamped>>

Record(c) ==
  /\ phase = "run" /\ st[c] = "flight"
  /\ st' = [st EXCEPT ![c] = "recorded"]
  /\ UNCHANGED <<near, looked, fresh, journal, checkpoint, phase, deleted, stamped>>

Near ==
  /\ phase = "run" /\ ~near /\ near' = TRUE
  /\ UNCHANGED <<st, looked, fresh, journal, checkpoint, phase, deleted, stamped>>

Look ==
  /\ phase = "run" /\ near /\ looked' = TRUE /\ fresh' = {}
  /\ checkpoint' = IF Checkpoints /\ ~(InFlight \subseteq checkpoint)
                     THEN InFlight ELSE checkpoint
  /\ UNCHANGED <<st, near, journal, phase, deleted, stamped>>

Expire ==
  /\ phase = "run" /\ near /\ looked /\ phase' = "expired"
  /\ UNCHANGED <<st, near, looked, fresh, journal, checkpoint, deleted, stamped>>

\* A failed deploy journals what it did not record.
End ==
  /\ phase = "run" /\ phase' = "ended"
  /\ journal' = InFlight
  /\ checkpoint' = IF Replaces THEN {} ELSE checkpoint
  /\ UNCHANGED <<st, near, looked, fresh, deleted, stamped>>

Succeed(dropFails) ==
  /\ phase = "run" /\ InFlight = {} /\ phase' = "saved"
  /\ checkpoint' = IF DropFirst /\ ~dropFails THEN {} ELSE checkpoint
  /\ stamped' = (DropFirst /\ dropFails)
  /\ UNCHANGED <<st, near, looked, fresh, journal, deleted>>

Clean ==
  /\ phase = "saved" /\ phase' = "cleaned"
  /\ UNCHANGED <<st, near, looked, fresh, journal, checkpoint, deleted, stamped>>

Next ==
  \/ \E f \in BOOLEAN : Succeed(f)
  \/ Clean
  \/ \E c \in Creates : Send(c) \/ Record(c)
  \/ Near \/ Look \/ Expire \/ End
  \/ /\ phase \in {"expired", "ended"} /\ phase' = "redeployed"
     /\ deleted' = (journal \cup checkpoint) \ (IF RecordCheck THEN Recorded ELSE {})
     /\ UNCHANGED <<st, near, looked, fresh, journal, checkpoint, stamped>>
  \/ phase \in {"redeployed", "cleaned"} /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ st \in [Creates -> {"idle", "flight", "recorded"}]
  /\ near \in BOOLEAN /\ looked \in BOOLEAN
  /\ fresh \subseteq Creates /\ journal \subseteq Creates
  /\ checkpoint \subseteq Creates /\ deleted \subseteq Creates
  /\ stamped \in BOOLEAN
  /\ phase \in {"run", "expired", "ended", "redeployed", "saved", "cleaned"}

\* Every create AWS runs at the expiry is in the journal.
NoCreateLost == phase = "expired" => (InFlight \ fresh) \subseteq checkpoint
\* A deploy that ended with a working session leaves its own segment only.
NoCheckpointLeft == phase = "ended" => checkpoint = {}
\* No rollback replays the checkpoint of a deploy that has deleted old copies.
NoReplayAfterCleanup == phase = "cleaned" => checkpoint = {} \/ stamped
\* An ordinary deploy, one that ends before the lead, writes no checkpoint.
NoEarlyWrite == ~near => checkpoint = {}
\* What a state record holds is never deleted as a leftover.
NoRecordedDelete == deleted \cap Recorded = {}
=============================================================================
