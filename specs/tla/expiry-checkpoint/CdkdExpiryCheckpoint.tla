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

   Code map:
     Look      expiry-checkpoint.ts#ExpiryCheckpointer its write, once the
               session has less than its lead left (Checkpoints); it writes
               only when a create has started that the last one lacks
     End       the deploy ends while the session works: its own last segment
               replaces the checkpoint, or a success drops it
               (journal-checkpoint.ts#isCheckpointSegment, Replaces)
     Expire    AWS refuses the session from here on
     Next      a later deploy deletes what the journal names, unless a record
               holds it (RecordCheck)

   Per create: idle, flight (AWS accepted it, its id or request token is
   known), recorded (its state save landed).

   Limits (not modelled): a create AWS accepts after the last look and that is
   still in progress at the expiry (fresh; the deploy names it and prints the
   import command); a session that tells no expiration, which is looked at from
   ten minutes on; a checkpoint write that fails (tried again until the
   expiry); the lock the expired deploy leaves. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Creates, Checkpoints, Replaces, RecordCheck

VARIABLES st, near, looked, fresh, journal, checkpoint, phase, deleted

vars == <<st, near, looked, fresh, journal, checkpoint, phase, deleted>>

InFlight == {c \in Creates : st[c] = "flight"}
Recorded == {c \in Creates : st[c] = "recorded"}

Init ==
  /\ st = [c \in Creates |-> "idle"] /\ near = FALSE /\ looked = FALSE
  /\ fresh = {} /\ journal = {} /\ checkpoint = {}
  /\ phase = "run" /\ deleted = {}

Send(c) ==
  /\ phase = "run" /\ st[c] = "idle"
  /\ st' = [st EXCEPT ![c] = "flight"] /\ fresh' = fresh \cup {c}
  /\ UNCHANGED <<near, looked, journal, checkpoint, phase, deleted>>

Record(c) ==
  /\ phase = "run" /\ st[c] = "flight"
  /\ st' = [st EXCEPT ![c] = "recorded"]
  /\ UNCHANGED <<near, looked, fresh, journal, checkpoint, phase, deleted>>

Near ==
  /\ phase = "run" /\ ~near /\ near' = TRUE
  /\ UNCHANGED <<st, looked, fresh, journal, checkpoint, phase, deleted>>

Look ==
  /\ phase = "run" /\ near /\ looked' = TRUE /\ fresh' = {}
  /\ checkpoint' = IF Checkpoints /\ ~(InFlight \subseteq checkpoint)
                     THEN InFlight ELSE checkpoint
  /\ UNCHANGED <<st, near, journal, phase, deleted>>

Expire ==
  /\ phase = "run" /\ near /\ looked /\ phase' = "expired"
  /\ UNCHANGED <<st, near, looked, fresh, journal, checkpoint, deleted>>

\* A failed deploy journals what it did not record; a success journals nothing.
End ==
  /\ phase = "run" /\ phase' = "ended"
  /\ journal' = InFlight
  /\ checkpoint' = IF Replaces THEN {} ELSE checkpoint
  /\ UNCHANGED <<st, near, looked, fresh, deleted>>

Next ==
  \/ \E c \in Creates : Send(c) \/ Record(c)
  \/ Near \/ Look \/ Expire \/ End
  \/ /\ phase \in {"expired", "ended"} /\ phase' = "redeployed"
     /\ deleted' = (journal \cup checkpoint) \ (IF RecordCheck THEN Recorded ELSE {})
     /\ UNCHANGED <<st, near, looked, fresh, journal, checkpoint>>
  \/ phase = "redeployed" /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ st \in [Creates -> {"idle", "flight", "recorded"}]
  /\ near \in BOOLEAN /\ looked \in BOOLEAN
  /\ fresh \subseteq Creates /\ journal \subseteq Creates
  /\ checkpoint \subseteq Creates /\ deleted \subseteq Creates
  /\ phase \in {"run", "expired", "ended", "redeployed"}

\* Every create AWS runs at the expiry is in the journal.
NoCreateLost == phase = "expired" => (InFlight \ fresh) \subseteq checkpoint
\* A deploy that ended with a working session leaves its own segment only.
NoCheckpointLeft == phase = "ended" => checkpoint = {}
\* An ordinary deploy, one that ends before the lead, writes no checkpoint.
NoEarlyWrite == ~near => checkpoint = {}
\* What a state record holds is never deleted as a leftover.
NoRecordedDelete == deleted \cap Recorded = {}
=============================================================================
