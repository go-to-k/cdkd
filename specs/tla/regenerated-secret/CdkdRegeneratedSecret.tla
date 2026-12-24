----------------------- MODULE CdkdRegeneratedSecret -----------------------
(* Reverting a changed `GenerateSecretString` makes AWS generate a NEW value:
   the one from before the deploy is not the secret's current value again.  A
   reader's record names the version it was last sent, and a rollback pins that
   version, so every restore after the regeneration must skip the pin (#9096,
   recurrence of #6591 and #6597, which skipped it inside one step only).

   Up to two failed deploys in a row are kept (`--no-rollback`).  Each changes
   the secret, its reader, or both.  The rollback reverts them newest first,
   the secret before the reader, and can be interrupted between any two steps;
   the re-run starts from the journal.  A reader whose own update failed is
   reverted before the completed resources.  It waits for a secret of its own
   stack, but not for a nested stack, so there the rollback must name it (#9124).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/regenerated-scope.ts
     src/deployment/rollback-executor/regenerated-secrets.ts
     src/deployment/rollback-executor/readers-behind.ts
     src/deployment/rollback-executor/replay-props.ts
     src/deployment/rollback-executor/replay-secrets.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/cli/commands/rollback/replay.ts
     src/deployment/nested-child-journal.ts

   Code map:
     Forward    a deploy: generates a version, updates the reader to it
     Secret     regenerated-scope.ts#noteRegeneratedSecrets after the revert;
                on a re-run the journaled op notes it again
     Reader     replay-secrets.ts#ReplayResolvers + replay-props.ts#ReplayPins:
                the pin, unless the set holds the secret; the restored record
                names the version sent (withRegeneratedVersions)
     nested     the secret is in a nested stack and the reader's update failed;
                readers-behind.ts#warnOfFailedReadersBehind names it
     Pop        rollback-journal.ts#popRollbackJournalSegment carries the set to
                the older segment (`regeneratedSecrets`) in the same write
     Interrupt  the process ends: the in-memory set is lost

   ASSUMPTIONS: one secret, one reader; a revert that fails is retried by a
   re-run, so only successful reverts are modelled; a reader the deploys did
   not touch keeps its value, as on CloudFormation; a failed reader the first run
   reverted is still known to the re-run (in the code its journal entry is gone,
   so an interrupt before its nested secret leaves it unnamed). *)
EXTENDS Naturals, Sequences

CONSTANTS Shared, Carry, Tell

\* `everRegen`: a ghost, whether this rollback regenerated the secret in any run.
VARIABLES ver, reader, journal, phase, noted, everRegen, sentOld, nested

vars == <<ver, reader, journal, phase, noted, everRegen, sentOld, nested>>

ReaderFirst == nested
FirstStep == IF ReaderFirst THEN "reader" ELSE "secret"

Seg == [secret : BOOLEAN, reader : BOOLEAN, pin : 0..2, done : BOOLEAN, rdone : BOOLEAN,
        regen : BOOLEAN]

Init ==
  /\ ver = 0 /\ reader = 0 /\ journal = <<>>
  /\ phase = "deploy"
  /\ noted = FALSE /\ everRegen = FALSE /\ sentOld = FALSE
  /\ nested \in BOOLEAN

Forward ==
  /\ phase = "deploy" /\ Len(journal) < 2
  /\ \E s, r \in BOOLEAN :
       /\ s \/ r
       /\ ver' = IF s THEN ver + 1 ELSE ver
       /\ reader' = IF r THEN ver' ELSE reader
       /\ journal' = Append(journal, [secret |-> s, reader |-> r, pin |-> reader,
                                      done |-> FALSE, rdone |-> FALSE, regen |-> FALSE])
  /\ UNCHANGED <<phase, noted, everRegen, sentOld, nested>>

Start ==
  /\ phase = "deploy" /\ Len(journal) > 0
  /\ phase' = FirstStep
  /\ UNCHANGED <<ver, reader, journal, noted, everRegen, sentOld, nested>>

Top == journal[Len(journal)]

\* The set a segment carries is noted when its replay starts, before either step.
Knows == noted \/ (Shared /\ Top.regen)

\* `done`: the record is back already, so the re-run sends nothing but still notes it.
Secret ==
  /\ phase = "secret"
  /\ ver' = IF Top.secret /\ ~Top.done THEN ver + 1 ELSE ver
  /\ journal' = [journal EXCEPT ![Len(journal)].done = Top.secret]
  /\ noted' = ((Shared /\ Knows) \/ Top.secret)
  /\ everRegen' = (everRegen \/ Top.secret)
  /\ phase' = IF ReaderFirst THEN "pop" ELSE "reader"
  \* What this deploy's reader was already sent is now an old value.
  /\ sentOld' = (sentOld \/ (ReaderFirst /\ ~Tell /\ Top.reader /\ Top.secret /\ ~Top.done))
  /\ UNCHANGED <<reader, nested>>

Reader ==
  /\ phase = "reader"
  /\ IF Top.reader /\ ~(ReaderFirst /\ Top.rdone)
       THEN LET sent == IF Knows THEN ver ELSE Top.pin IN
            /\ reader' = sent
            /\ sentOld' = (sentOld \/ (everRegen /\ sent # ver))
       ELSE UNCHANGED <<reader, sentOld>>
  /\ phase' = IF ReaderFirst THEN "secret" ELSE "pop"
  \* A failed reader leaves the journal once it is reverted.
  /\ journal' = [journal EXCEPT ![Len(journal)].rdone = Top.reader]
  /\ noted' = Knows
  /\ UNCHANGED <<ver, everRegen, nested>>

Pop ==
  /\ phase = "pop"
  /\ LET rest == SubSeq(journal, 1, Len(journal) - 1) IN
       /\ journal' = IF Carry /\ noted /\ Len(rest) > 0
                       THEN [rest EXCEPT ![Len(rest)].regen = TRUE] ELSE rest
       /\ phase' = IF Len(rest) = 0 THEN "done" ELSE FirstStep
  /\ UNCHANGED <<ver, reader, noted, everRegen, sentOld, nested>>

Interrupt ==
  /\ phase \in {"secret", "reader", "pop"} /\ noted
  /\ noted' = FALSE /\ phase' = FirstStep
  /\ UNCHANGED <<ver, reader, journal, everRegen, sentOld, nested>>

Done == phase = "done" /\ UNCHANGED vars

Next == Forward \/ Start \/ Secret \/ Reader \/ Pop \/ Interrupt \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ ver \in 0..4 /\ reader \in 0..4
  /\ journal \in UNION {[1..n -> Seg] : n \in 0..2}
  /\ phase \in {"deploy", "secret", "reader", "pop", "done"}
  /\ noted \in BOOLEAN /\ everRegen \in BOOLEAN /\ sentOld \in BOOLEAN
  /\ nested \in BOOLEAN

\* No restore leaves its reader, unnamed, at a value the secret no longer holds.
NoOldPassword == ~sentOld
=============================================================================
