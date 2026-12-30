--------------------------- MODULE CdkdKeptCreates ---------------------------
(* `cdkd rollback` over two kept journal segments, where the newer segment's
   deploy wrote T, whose record depends on A, and an older segment's deploy
   replaced A.  Found in review of #9398: #9400 -- the older segment's replay
   knew nothing of what the newer one left in state, so its delete-first
   reversal deleted the copy of A that T, left on the newer deploy's copy,
   still reads.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/newer-readers-preflight.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/state/s3-state-backend/shared.ts
     src/deployment/nested-child-journal.ts
     src/state/newer-ids.ts
     src/deployment/rollback-executor/restored-records.ts
     src/deployment/rollback-executor/left-live-reads.ts

   One carried set, and a check before the older segment runs: every pop or
   drop of a segment writes its op ids onto the next older segment in the same
   journal write (shared.ts `carrySupersededIds`), and beside them those whose
   record its rollback proved it put back (`restoredRecords`: the properties
   and dependencies from before that deploy, on the same copy, restored-records.ts `restoredByReplay`), which the check
   leaves out (newer-ids.ts).  Before any op of a segment
   runs, the ids in that set still in state that no op of the segment leaves
   as the older deploy left them (a revert, restore-policies or already-done
   verdict; not a revert reading an --orphan id, which a held reader keeps on
   the newer copy) are walked
   through their records' dependencies, continuing only through other such
   records; if an edge reaches an id this segment's rollback acts on at all
   (any verdict that changes AWS -- not a skip, an orphan or a refusal, which
   raises its own error: a revert changes what a reader reads as surely as a
   delete; verdicts read as the run reads them), the segment is
   refused: nothing runs, the journal is kept, and the run stops
   (newer-readers-preflight.ts `newerReaderHit`, called by
   rollback/replay.ts and nested-child-journal.ts).  The model's T has no op
   in S1, so no verdict owns it.  A copy S2's rollback leaves live by a
   template's policy (`Retain`) that state names nowhere reads T and A; as
   S2's replay ends it is saved onto S1's entry, the segment below S2's
   (`leftLiveCopies`, Recorded, #9767; rollback-journal.ts
   `addRollbackJournalEvidence`), and refuses S1 whatever S1 changes that it
   reads.  A segment is held only by the copies on it and on newer segments
   (Contained; left-live-reads.ts `newerLeftLiveCopies`), so a re-run of S2
   after a stop between that save and its pop runs S2.  A T that S2's
   rollback puts back exactly as S1's deploy left it (tFwd) is left out of the
   walk only where S1's own op on T undoes it (tOwn = "act"; a reversal,
   revert or delete, never a skip) and no copy of T is on S1 (Forward, OwnActs,
   #9767; newer-readers-preflight.ts `forwardResult`).  The walk still goes on
   from such a T: A, which stands for every record S1 changes that T reads,
   directly or through any records, changed here or not, is passed only while its record is
   S1's own result, settled (aOwn); one carrying a newer deploy's value or one
   not settled is a hit, as a held T reads it as it is (DepWalked, #9767;
   newer-readers-preflight.ts `proven`).

   History (Init): S1 (older) holds A's op, whose verdict is a delete-first
   reversal, an in-place revert, or a non-act (a skip, orphan or refusal); S2 (newer) holds T's op.  T and A
   are live and in state, A as the newer deploy left it (aIntact).

     StepT    S2's replay of T: leaves T on its deploy's copy (kept for a
              listed copy, or skipped), restores it to a record that still
              depends on A, or deletes T.  A re-run of S2 finds T as the
              first pass left it.  Any pass may leave the copy (copyLive),
              saved onto S1 (onS1) when Recorded, before the step's state
              save (AtStep; left-live-copies.ts `stepKept`), else only at
              the pop, held in memory until then (pending).  Without Chain,
              S2 may also put T back as S1's deploy left it, on S1's copy,
              reading S1's A (tFwd): S1 replaced T too, and its op on T is
              one S1's run undoes or skips (tOwn).
     PopS2    the pop, carrying S2's op ids onto S1 when Carry (main), and
              T as put back when Proven (main) and StepT did not leave it.
     StepA    S1: the check, then A's op (a reversal or revert changes A).  Chain: T reads M, another
              record a newer deploy wrote and S1 leaves, and M reads A; the
              walk follows M's dependencies when Closure (main).
     Rewrite  between two runs an import, or an older cdkd that knows no
              proofs, writes T again.  The saved proof is a digest of the
              record put back; the check takes it only while the record still
              has that digest (Checked, main; newer-ids.ts `stillRestored`).
   A Ctrl-C may land between any two steps (MaxInterrupts); a re-run reads
   only the journal.

   Witnesses: Carry = FALSE (`K-prefix`), main before #9400: S1 was told
   nothing and changed the A T reads; Closure = FALSE (`K-chain-prefix`):
   only T's direct dependencies were checked, so A was changed under the copy
   T reaches through the newer M; Proven = FALSE (`K-restored-prefix`), main
   before #9601: a T put back whole still refused S1, on every re-run;
   Checked = FALSE (`K-stale-proof`), a design never shipped: a bare mark that T
   was put back outlives the next write of T; Recorded = FALSE
   (`K-unrecorded-prefix`), main before #9767: nothing kept the copy S2's
   rollback left, so S1 changed what it reads; Contained = FALSE
   (`K-uncontained-prefix`), a rejected design: a segment held by the copy on
   the one below refused its own re-run; AtStep = FALSE (`K-leave-prefix`),
   found in review of #9767: a copy saved only as S2 leaves is lost to a stop
   after the step's state save, and a re-run that finds the step done leaves
   it unsaved; Forward = FALSE (`K-forward-prefix`), main before #9767: a T
   put back as S1's deploy left it still refused S1, on every re-run;
   OwnActs = FALSE (`K-forward-skip-prefix`), found in review of #9767: a T
   S1 skips, exempted, is left reading the A S1 changes; DepWalked = FALSE
   (`K-forward-dep-prefix`), found in review of #9767: a T S1 undoes, exempted
   while A carries a newer deploy's value, is held at run time and left
   reading the A S1 changes (A beyond another record, newer or with no op
   here, or beside an A S1 changes and has proven, is the same trace, as is
   a T reading nothing S1 changes but through other records, walked only from
   the records that read it directly while another record's read refuses S1). *)
EXTENDS Naturals

CONSTANTS Carry, MaxInterrupts, Chain, Closure, Proven, Checked, Recorded, Contained, AtStep,
  Forward, OwnActs, DepWalked

VARIABLES aAct, tInState, tLeft, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase,
  copyLive, onS1, selfRefused, pending, tFwd, tOwn, aOwn

vars == <<aAct, tInState, tLeft, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase,
  copyLive, onS1, selfRefused, pending, tFwd, tOwn, aOwn>>

Init ==
  /\ aAct \in {"reverse", "revert", "skip"}
  /\ tInState = TRUE /\ tLeft = TRUE /\ aIntact = TRUE /\ refused = FALSE
  /\ segs = 2 /\ s1Carried = {} /\ s1Restored = {}
  /\ failed = FALSE /\ interrupts = 0 /\ phase = "T"
  /\ copyLive = FALSE /\ onS1 = FALSE /\ selfRefused = FALSE /\ pending = FALSE
  /\ tFwd = FALSE /\ tOwn \in {"act", "skip"} /\ aOwn \in BOOLEAN

\* S2's check reads the copies on S2 and above, or, without Contained, also those on S1.
StepT ==
  /\ ~failed /\ ~selfRefused /\ segs = 2 /\ phase = "T"
  /\ IF ~Contained /\ onS1
       THEN /\ selfRefused' = TRUE
            /\ UNCHANGED <<tInState, tLeft, copyLive, onS1, phase, pending, tFwd>>
       ELSE /\ \/ UNCHANGED <<tInState, tLeft, tFwd>>
               \/ tLeft /\ tLeft' = FALSE /\ UNCHANGED <<tInState, tFwd>>
               \/ tLeft /\ ~Chain /\ tLeft' = FALSE /\ tFwd' = TRUE /\ UNCHANGED tInState
               \/ tLeft /\ tLeft' = FALSE /\ tInState' = FALSE /\ UNCHANGED tFwd
            /\ \E left \in BOOLEAN :
                 /\ copyLive' = (copyLive \/ left)
                 /\ onS1' = (onS1 \/ (Recorded /\ AtStep /\ left))
                 /\ pending' = (pending \/ (Recorded /\ ~AtStep /\ left))
            /\ phase' = "pop" /\ UNCHANGED selfRefused
  /\ UNCHANGED <<aAct, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, tOwn, aOwn>>

PopS2 ==
  /\ ~failed /\ segs = 2 /\ phase = "pop"
  /\ segs' = 1
  /\ s1Carried' = IF Carry THEN {"T"} ELSE {}
  \* A replacement's record put back is never proven by its digest.
  /\ s1Restored' = IF Proven /\ ~tLeft /\ ~tFwd THEN {"T"} ELSE {}
  /\ phase' = "A"
  /\ onS1' = (onS1 \/ pending) /\ pending' = FALSE
  /\ UNCHANGED <<aAct, tInState, tLeft, aIntact, refused, failed, interrupts, copyLive, selfRefused, tFwd, tOwn, aOwn>>

\* The proofs the check takes: Checked, only while the record is the one put back.
trusted == IF Checked /\ tLeft THEN {} ELSE s1Restored

\* The check before S1 runs, then A's reversal.  A refusal changes nothing and
\* keeps S1; a re-run refuses again, and `cdkd deploy` is the way out.
StepA ==
  /\ ~failed /\ ~refused /\ segs = 1 /\ phase = "A"
  /\ LET forward == Forward /\ tFwd /\ (tOwn = "act" \/ ~OwnActs) /\ ~onS1 /\ (aOwn \/ ~DepWalked)
         newerHit == tInState /\ "T" \in s1Carried \ trusted /\ (~Chain \/ Closure) /\ ~forward
         hit == aAct # "skip" /\ (newerHit \/ onS1)
     IN IF hit
          THEN /\ refused' = TRUE /\ UNCHANGED <<aIntact, segs>>
          ELSE /\ aIntact' = (aIntact /\ aAct = "skip") /\ segs' = 0 /\ UNCHANGED refused
  /\ UNCHANGED <<aAct, tInState, tLeft, s1Carried, s1Restored, failed, interrupts, phase, copyLive, onS1, selfRefused, pending, tFwd, tOwn, aOwn>>

Interrupt ==
  /\ ~failed /\ ~refused /\ ~selfRefused /\ segs > 0 /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<aAct, tInState, tLeft, aIntact, refused, segs, s1Carried, s1Restored, phase, copyLive, onS1, selfRefused, pending, tFwd, tOwn, aOwn>>

Rerun ==
  /\ failed /\ segs > 0
  /\ failed' = FALSE
  /\ phase' = IF segs = 2 THEN "T" ELSE "A"
  \* What the stopped run held in memory is gone.
  /\ pending' = FALSE
  /\ UNCHANGED <<aAct, tInState, tLeft, aIntact, refused, segs, s1Carried, s1Restored, interrupts, copyLive, onS1, selfRefused, tFwd, tOwn, aOwn>>

\* Between two runs T is written again without a segment of its own, reading A's copy.
Rewrite ==
  /\ failed /\ segs = 1 /\ tInState /\ ~tLeft
  /\ tLeft' = TRUE /\ tFwd' = FALSE
  /\ UNCHANGED <<aAct, tInState, aIntact, refused, segs, s1Carried, s1Restored, failed, interrupts, phase, copyLive, onS1, selfRefused, pending, tOwn, aOwn>>

Done == (segs = 0 \/ refused \/ selfRefused) /\ UNCHANGED vars

Next == StepT \/ PopS2 \/ StepA \/ Interrupt \/ Rerun \/ Rewrite \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepT) /\ WF_vars(PopS2) /\ WF_vars(StepA) /\ WF_vars(Rerun)

TypeOK ==
  /\ aAct \in {"reverse", "revert", "skip"} /\ tInState \in BOOLEAN /\ tLeft \in BOOLEAN /\ aIntact \in BOOLEAN /\ refused \in BOOLEAN
  /\ segs \in 0..2 /\ s1Carried \subseteq {"T"} /\ s1Restored \subseteq {"T"} /\ failed \in BOOLEAN
  /\ copyLive \in BOOLEAN /\ onS1 \in BOOLEAN /\ selfRefused \in BOOLEAN /\ pending \in BOOLEAN
  /\ tFwd \in BOOLEAN /\ tOwn \in {"act", "skip"} /\ aOwn \in BOOLEAN

\* NoDeleteReadByNewer (#9400): the rollback never changes what a record a newer
\* segment's rollback left on its deploy's copy reaches, or what a copy it kept by policy reads (#9767),
\* or what a T put back as S1's deploy left it reads where S1 leaves T as it is.
readsA == tInState /\ (tLeft \/ (tFwd /\ (tOwn = "skip" \/ ~aOwn)))
NoDeleteReadByNewer == readsA \/ copyLive => aIntact
\* The carried ids cover every record the newer replay did not restore.
CarriedCoversLeft == segs < 2 /\ phase # "pop" /\ tInState /\ tLeft => "T" \in s1Carried \ trusted
\* A refusal only where a newer record is left on its deploy's copy (#9601) and A is acted on.
RefusesOnlyForLeft == refused => aAct # "skip" /\ (readsA \/ copyLive)
\* A segment's re-run is never refused by the copy its own rollback left (#9767).
OwnSegmentRuns == ~selfRefused
Converges == <>(segs = 0 \/ refused \/ selfRefused)
=============================================================================
