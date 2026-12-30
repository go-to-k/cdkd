--------------------------- MODULE CdkdMovedIdCleanup ---------------------------
(* `cdkd rollback` of a custom resource A whose handler derives its physical id
   from its properties: the failed deploy moved A's id from a to b, and three
   readers took b -- M, an SSM parameter the deploy updated, N, one it
   created, and F, one whose UPDATE onto b failed after AWS may have taken it
   (its record still names a).  A's revert takes a back (#9713), and the moved-id
   cleanup sends b its Delete once the segment's replay completes.  #9470: the
   cleanup checked only that no record held b as its physical id, so it
   deleted b while a reader whose revert failed, or that `--orphan` left on
   it, still named b.  #9515: it also missed F's attempt, and a re-run after
   an interrupt had lost what the interrupted run left live.  #9651: K, a copy
   the replay itself leaves live while neither state nor a listed row records
   it, reads b and X's new copy x; the cleanup and X's new-copy delete saw
   only what was recorded, so both deleted under K.  Then a delete path that
   read the registry on its own could forget to: the interrupt flush of X's
   deferred delete read K's tracked note but not the cleanup's queue, so x
   went while K, an unlisted moved-off id still queued, stayed live.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/left-live-reads.ts
     src/deployment/rollback-executor.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/delete-gate.ts
     src/deployment/rollback-executor/in-update-repoint.ts
     src/deployment/rollback-executor/left-live-seed.ts
     src/deployment/rollback-executor/registry-identity.ts
     src/deployment/rollback-executor/copy-aliases.ts
     src/deployment/rollback-executor/moved-id-readers.ts
     src/cli/commands/rollback/deferred-readers.ts
     src/types/rollback-journal-left-live-reads.ts

   The fix (replay-moved-id-cleanup.ts `runMovedIdCleanups`, through
   moved-id-readers.ts `movedIdReaders`): before the Delete, a record in state, a listed copy, or a
   created resource the replay dropped from state while leaving it live in AWS
   (replay-orphan-delete.ts `replayOrphanFlag`, `replayOrphanRetain`) whose
   dependencies name A and whose properties name b (or an attribute the revert
   changed) keeps b, listed for the next deploy (ReaderCheck).  N stands for
   every resource dropped from state but left live: a replacement's or a
   re-adopt's new copy kept by `UpdateReplacePolicy: Retain`, a failed CREATE
   kept by `DeletionPolicy: Retain`, and the same notes reaching a nested
   child's queue.  The dropped resources are noted per run, not per segment
   (`segmentCleanupOptions` keys them by the run's superseded host), so an
   older segment's cleanup sees what a newer one left (AcrossSegments);
   LeftLive switches the note off.  A failed op's attempt is noted from the
   segment's journal (`attemptReader`) and never settled, even by a revert:
   it keeps b for the run, a needless keep the next deploy deletes
   (AttemptReaders).  What the run left live is saved on the journal segment
   before each step's state save, which does not land without it, and before
   its pop (left-live-reads.ts `withLeftLiveReads`), so a re-run after an
   interrupt still knows it: Persist.

   TRUTH and VISIBILITY are separate for K: kLive is what AWS holds, kTracked
   what the run's left-live registry (replay-moved-id-cleanup.ts
   `noteLeftLiveCopy`, keyed by the superseded host) holds.  Decisions read
   only kTracked; NoReaderOnDeletedId and NoDeleteUnderReader judge kLive.
   Every leave-live site writes the registry (RegistryComplete).  K is a copy
   left by a failure, recorded nowhere: a reversal's new copy kept or whose
   delete failed unlisted (finish.ts, and an unlistable deferred delete in
   replay-completed.ts), a moved-off id kept or failed unlisted
   (`runMovedIdCleanups`), a failed re-create's leftover.  X's new-copy check
   reads it through `leftLiveCopyReaders` (replay-completed.ts
   `newCopyReaders`).  A copy a policy left (`Retain`, `Snapshot`,
   `--orphan`) is N: the cleanup keeps b for it, a new-copy delete does not,
   as in CloudFormation.  Every rollback delete is sent through one gate
   (delete-gate.ts `sendGatedDelete`), which reads the registry and the
   cleanup's queue at send time (RegistryRead, QueuedRead): K queued (kQueued,
   in the queue, its note not written yet) holds x, and X's delete waits for
   the cleanup.  An interrupt (Interrupt) stops the steps; the cleanup then
   sends nothing and notes each queued id it leaves live.  With
   RegistryComplete = FALSE, LeaveLiveUntracked is the environment's move:
   the copy stays in AWS and nothing records it.  The class invariant is
   RegistryHolds: a live copy out of state is tracked.  #9656: K's read of x
   was not saved (only reads of a custom resource's id were), so a re-run after
   K's step left the journal (kPopped) deleted x under K.  The reads of every
   copy a failure left are saved now (replay-moved-id-cleanup.ts `leftLiveReadsOf`,
   read back by `savedReaders` and held by `leftLiveCopyReaders` and the gate's
   in-update arm): SaveCopyReads.  A copy only seeded (a moved-off id whose cleanup a kill
   skipped, CrashQueued) is saved by the pop, markLeft or failed-op strip that takes the journal
   entry seeding it (left-live-reads.ts `withLeftLiveReads`, deferred-readers.ts
   `failedOpsSetter`), or a second kill right after (PopKCrash) loses it: SaveSeededReads.
   #9667: F's attempt also reads T, a resource the deploy created; with no revert of F (no
   `--revert-failed`, a failed or partial one) T's rolled-back CREATE was deleted under it, as the
   attempt was noted only as a reader of moved-off ids.  F's attempt-reads entry now holds every
   delete it may read (moved-id-readers.ts `attemptReadsReader`, the gate's `attempting`) until its
   revert lands (delete-gate.ts `settleRevertedAttempt`), and is saved like a seed when its
   segment leaves the journal: AttemptHolds, StepT.

   History (Init): A is at b, and a is live (the forward deploy left it for its
   own cleanup).  M names b and is in state.  N names b and is in state, its
   op in A's segment or a newer one (nSeg).  F's record names a; its AWS
   resource names b unless AWS refused the update, its failed op in A's
   segment or a newer one (fSeg).

     StepN    N's rollback: deleted, or left live and dropped from state
              (`--orphan` or `DeletionPolicy: Retain`).  A newer segment's N
              runs before A's segment.
     StepF    F's failed op: reverted to a, or left on b (`--orphan`, no
              `--revert-failed`, a failed revert); its noted attempt stays.
     StepM    M's revert: back to a, or left on b (a failed revert, `--orphan`).
     CrashQueued  killed while K is queued: the re-run seeds K and queues nothing for it.
     PopKCrash    that re-run pops K's segment and is killed right after.
     Crash    the run stops before A's revert; the re-run keeps only what the
              journal holds.  F's op in A's segment is still journaled; a newer
              segment's, and N's step, are not; nor is K's op once its step ran.
     RevertA  A's revert answers a; b is queued for the cleanup.
     Cleanup  after every op of A's segment: delete b, or keep it for a reader.
     StepK    K's step: deleted, or left live (tracked, or untracked when the
              registry is incomplete); dropped from state either way.
              Or queued: K is a moved-off id the cleanup decides (kQueued).
     StepX    X's reversal, after K's step (or its interrupt flush), in this pass or
              the re-run: deletes its new copy x unless a tracked reader names it;
              while K is queued it waits for the cleanup.
     StepU    U's revert replaces it in the provider's update(), deleting U's copy u
              (K reads it) unless the replace hook's gate holds it.
     Interrupt  the pass stops taking steps; the flush and the cleanup still
              run (CleanupInterrupted sends nothing).

   Witnesses: ReaderCheck = FALSE (`M-prefix`), main before #9470: b is deleted
   under M; LeftLive = FALSE (`M-left-prefix`): N, dropped from state, is not
   seen; AcrossSegments = FALSE (`M-seg-prefix`): N, dropped by a newer
   segment, is not seen by A's; AttemptReaders = FALSE (`M-attempt-prefix`),
   main before #9515: F's attempt is not seen; Persist = FALSE
   (`M-persist-prefix`), main before #9515: the re-run forgets N and a newer
   segment's F; RegistryComplete = FALSE (`M-registry-prefix`), main before
   #9651: K is left live untracked, and b or x is deleted under it;
   QueuedRead = FALSE (`M-flush-prefix`): the interrupt flush deletes x while K
   is queued; RegistryRead = FALSE (`M-gate-prefix`): a delete path ignores the
   registry the leave-live sites write; SaveCopyReads = FALSE (`M-xsave-prefix`), main before
   #9656: a re-run deletes x under K; SaveSeededReads = FALSE (`M-xseed-prefix`): after two kills
   a run deletes x under the seeded K; InUpdateRead = FALSE (`M-inupdate-prefix`): a provider
   that replaces inside its own update() deletes U's copy without the rollback's replace hook
   asking the gate; RemoveUnconfirmed = TRUE (`M-remove-prefix`): an entry leaves the registry
   without a confirmed delete; AttemptHolds = FALSE (`M-attemptreads-prefix`), main before #9667:
   T is deleted under F's unreverted attempt.  The registry is seeded (SeedRegistry): K is in it from the start
   and leaves only when it is deleted, so a leave-live site that forgets its note
   (RegistryComplete = FALSE, `M-forget`) still holds; `M-registry-prefix` and
   `M-registry-x-prefix` are the unseeded polarity.

   The registry's relations are monotone (#9651), modelled once the cleanup is over as a second
   machine over registry entries (RegDelete): each entry is a copy, its logical id, the resource it
   names, the logical ids its record depends on, or no record (unknown reads), and whether a failed
   op made it.  A delete of a resource sends unless an entry, live, reads it; a delete that lands
   retires the entries matching it (delete-gate.ts `retire`).  Match and reads follow the code:
   ResourceIdentity matches by resource and reads through every logical id whose record names the
   target (registry-identity.ts `namesCopy`, copy-aliases.ts `aliasesOf`), else by logical id;
   UnknownReads lets a copy with no record read anything (left-live-seed.ts `readsUnknown`), else
   only what a needle spots in its bag; PeerProvenance: a failed op's copy reads no copy another
   failed op of its segment made (`namesNone`).  Y1 and Y2 are two copies of one logical id, Y2
   reading X's copy z; L reads s through A while B names s too; W, made by a failed op with no
   record, may read z; V is another failed op's copy.  Witnesses: `M-needle-prefix`
   (NoRegistryDeleteUnderReader), `M-row-prefix` (NoRegistryDeleteUnderReader), `M-peer-prefix`
   (NoPeerDeadlock); Z1 and Z2 are two notes of one copy of Z, the second reading Q's copy q, merged by
   RegMerge (replay-moved-id-cleanup.ts `noteLeftLive`): MonotoneMerge = FALSE (`M-merge-prefix`)
   keeps only the first note's reads (NoRegistryDeleteUnderReader). *)
EXTENDS Naturals

CONSTANTS ReaderCheck, LeftLive, AcrossSegments, AttemptReaders, Persist, RegistryComplete,
          RegistryRead, QueuedRead, InUpdateRead, SeedRegistry, RemoveUnconfirmed,
          UnknownReads, ResourceIdentity, PeerProvenance, MonotoneMerge, SaveCopyReads,
          SaveSeededReads, AttemptHolds

VARIABLES aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
          fAt, fDone, fNoted, fSeg, crashed, kLive, kInState, kTracked, kDone, xLive, xDone,
          kQueued, intr, uLive, uDone, live, reg, regDone, heldBy, wReadsZ, wNeedle, y2ReadsZ,
          kPopped, kReseeded, crash2, tLive, tDone, fHolds

vars == <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
          fAt, fDone, fNoted, fSeg, crashed, kLive, kInState, kTracked, kDone, xLive, xDone,
          kQueued, intr, uLive, uDone, live, reg, regDone, heldBy, wReadsZ, wNeedle, y2ReadsZ,
          kPopped, kReseeded, crash2, tLive, tDone, fHolds>>

\* T, created by the deploy, which F's attempt reads when AWS took it; fHolds: F's attempt-reads
\* entry, in the registry until F's revert lands.
tVars == <<tLive, tDone, fHolds>>

mVars == <<live, reg, regDone, heldBy, wReadsZ, wNeedle, y2ReadsZ>>
kVars == <<kLive, kInState, kTracked, kDone, xLive, xDone, kQueued, uLive, uDone, live, reg,
           regDone, heldBy, wReadsZ, wNeedle, y2ReadsZ, kPopped, kReseeded, crash2>>

\* What a re-run knows of K's reads beyond b: its own note while its op is journaled, else only a
\* saved read (SaveCopyReads).
KnowsKReads == ~(crashed /\ kPopped) \/ SaveCopyReads

Entry(n, l, r, d, u, f) == [name |-> n, lid |-> l, res |-> r, deps |-> d, unknown |-> u, failed |-> f]
Entries(y2) ==
  { Entry("Y1", "Y", "r1", {}, FALSE, FALSE),
    Entry("Y2", "Y", "r2", IF y2 THEN {"X"} ELSE {}, FALSE, FALSE),
    Entry("L", "L", "l", {"A"}, FALSE, FALSE), Entry("W", "W", "w", {}, TRUE, TRUE),
    Entry("V", "V", "v", {}, TRUE, TRUE),
    Entry("Z1", "Z", "zr", {}, FALSE, FALSE), Entry("Z2", "Z", "zr", {"Q"}, FALSE, FALSE) }
\* Two notes of Z's one copy merged (noteLeftLive): MonotoneMerge keeps both notes' reads.
Merged == Entry("Z", "Z", "zr", IF MonotoneMerge THEN {"Q"} ELSE {}, FALSE, FALSE)
\* Each logical id's state record, by the resource it names.
Records == [X |-> "z", A |-> "s", B |-> "s"]
\* In the order the witnesses need (Y1 before X, W and V before X, B, Q last): the order of the
\* replay is not what this machine checks, the relations are.
Targets ==
  { [lid |-> "Y", res |-> "r1", failed |-> FALSE, ord |-> 1],
    [lid |-> "W", res |-> "w", failed |-> TRUE, ord |-> 2],
    [lid |-> "V", res |-> "v", failed |-> TRUE, ord |-> 3],
    [lid |-> "X", res |-> "z", failed |-> FALSE, ord |-> 4],
    [lid |-> "B", res |-> "s", failed |-> FALSE, ord |-> 5],
    [lid |-> "Q", res |-> "q", failed |-> FALSE, ord |-> 6] }
Match(e, t) == IF ResourceIdentity THEN e.res = t.res ELSE e.lid = t.lid
Aliases(t) == {t.lid} \cup (IF ResourceIdentity
                             THEN {l \in DOMAIN Records : Records[l] = t.res} ELSE {})
\* What the gate reads: never its own logical id or resource, never a peer failed copy.
Reads(e, t) ==
  /\ e.lid # t.lid /\ ~Match(e, t)
  /\ ~(PeerProvenance /\ e.failed /\ t.failed)
  /\ IF e.unknown THEN UnknownReads \/ (e.name = "W" /\ wReadsZ /\ wNeedle /\ t.res = "z")
     ELSE e.deps \cap Aliases(t) # {}
\* What AWS holds: Y2 reads z, L reads s, W reads z when wReadsZ.
TruthReads(e, r) ==
  \/ e.name = "Y2" /\ r = "z" /\ y2ReadsZ
  \/ e.name = "L" /\ r = "s"
  \/ e.name = "W" /\ r = "z" /\ wReadsZ
  \/ e.name = "Z2" /\ r = "q"

Init ==
  /\ aAt = "b" /\ bLive = TRUE
  /\ mReads = "b" /\ mDone = FALSE
  /\ nLive = TRUE /\ nInState = TRUE /\ nDone = FALSE /\ noted = FALSE
  /\ queued = FALSE /\ cleaned = FALSE
  /\ nSeg \in {"same", "newer"}
  \* fAt = "a": AWS refused F's update, so its attempt is not noted.
  /\ fAt \in {"a", "b"} /\ fDone = FALSE /\ fNoted = (AttemptReaders /\ fAt = "b")
  /\ fSeg \in {"same", "newer"}
  /\ crashed = FALSE
  \* Seeded: a copy that may be live is in the registry from the start (SeedRegistry).
  /\ kLive = TRUE /\ kInState = TRUE /\ kTracked = SeedRegistry /\ kDone = FALSE
  /\ xLive = TRUE /\ xDone = FALSE
  /\ kQueued = FALSE /\ intr = FALSE
  /\ uLive = TRUE /\ uDone = FALSE
  /\ kPopped = FALSE /\ kReseeded = FALSE /\ crash2 = FALSE
  /\ y2ReadsZ \in BOOLEAN
  /\ live = {"z", "r1", "r2", "s", "l", "w", "v", "zr", "q"} /\ reg = Entries(y2ReadsZ) /\ regDone = {}
  /\ heldBy = {} /\ wReadsZ \in BOOLEAN /\ wNeedle \in BOOLEAN
  /\ tLive = TRUE /\ tDone = FALSE /\ fHolds = (AttemptHolds /\ fAt = "b")

StepN ==
  /\ ~nDone /\ ~cleaned /\ ~intr
  /\ \/ nLive' = FALSE /\ UNCHANGED noted
     \/ nLive' = TRUE /\ noted' = (LeftLive /\ (nSeg = "same" \/ AcrossSegments))
  /\ nInState' = FALSE /\ nDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, queued, cleaned, nSeg, fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED kVars
  /\ UNCHANGED tVars

StepF ==
  /\ ~fDone /\ ~cleaned /\ ~intr
  /\ fAt' \in (IF fAt = "a" THEN {"a"} ELSE {"a", "b"})
  /\ fNoted' = (fNoted /\ (fSeg = "same" \/ AcrossSegments))
  /\ fDone' = TRUE
  \* Only a landed revert lets the attempt's reads go (delete-gate.ts `settleRevertedAttempt`).
  /\ fHolds' = (fHolds /\ fAt' = "b")
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fSeg, crashed, intr>>
  /\ UNCHANGED kVars
  /\ UNCHANGED <<tLive, tDone>>

StepM ==
  /\ ~mDone /\ ~intr /\ (nSeg = "newer" => nDone) /\ (fSeg = "newer" => fDone)
  /\ mReads' \in {"a", "b"} /\ mDone' = TRUE
  /\ UNCHANGED <<aAt, bLive, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED kVars
  /\ UNCHANGED tVars

\* Not while K is queued: the queue is memory only, and a re-run's view of it is #9656's.
Crash ==
  /\ ~crashed /\ ~intr /\ ~kQueued /\ aAt = "b"
  /\ crashed' = TRUE
  /\ noted' = (noted /\ Persist)
  \* An op not yet replayed is still journaled; a newer segment's left one was popped.
  /\ fNoted' = IF ~fDone THEN fNoted
               ELSE fNoted /\ (Persist \/ fSeg = "same")
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, queued, cleaned, nSeg,
                 fAt, fDone, fSeg, intr>>
  \* K reads b, a custom resource's id: its note is saved like N's.
  /\ kTracked' = (kTracked /\ Persist)
  \* Once K's step ran, its op is no longer journaled: the re-run does not seed it again.
  /\ kPopped' = kDone
  /\ UNCHANGED kQueued
  /\ UNCHANGED <<kLive, kInState, kDone, xLive, xDone, uLive, uDone, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED tVars

\* Killed after K's revert saved its record, before its cleanup: K stays live, and the re-run
\* seeds it from its still-journaled segment but queues no cleanup for it (its record is back).
CrashQueued ==
  /\ ~crashed /\ ~intr /\ kQueued /\ aAt = "b"
  /\ crashed' = TRUE
  /\ noted' = (noted /\ Persist)
  /\ fNoted' = IF ~fDone THEN fNoted
               ELSE fNoted /\ (Persist \/ fSeg = "same")
  /\ kQueued' = FALSE /\ kTracked' = SeedRegistry /\ kReseeded' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, queued, cleaned, nSeg,
                 fAt, fDone, fSeg, intr>>
  /\ UNCHANGED <<kLive, kInState, kDone, xLive, xDone, uLive, uDone, kPopped, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED tVars

\* The re-run pops K's segment and is killed at once: the next run knows the seeded K only from
\* a read the pop saved first (SaveSeededReads).
PopKCrash ==
  /\ kReseeded /\ ~crash2 /\ ~xDone /\ ~uDone
  /\ crash2' = TRUE /\ kPopped' = TRUE
  /\ kTracked' = (kTracked /\ SaveSeededReads)
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED <<kLive, kInState, kDone, xLive, xDone, kQueued, uLive, uDone, kReseeded>>
  /\ UNCHANGED mVars
  /\ UNCHANGED tVars

RevertA ==
  /\ aAt = "b" /\ ~intr /\ (nSeg = "newer" => nDone) /\ (fSeg = "newer" => fDone)
  /\ aAt' = "a" /\ queued' = TRUE
  /\ UNCHANGED <<bLive, mReads, mDone, nLive, nInState, nDone, noted, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED kVars
  /\ UNCHANGED tVars

\* A queued K goes first (`dependentsFirst`: it reads b): deleted, or kept and noted.
Cleanup ==
  /\ queued /\ ~cleaned /\ mDone /\ nDone /\ fDone /\ kDone /\ ~intr
  /\ IF kQueued
       THEN /\ kLive' \in BOOLEAN
            /\ kTracked' = (kLive' /\ (RegistryComplete \/ (SeedRegistry /\ kTracked)))
       ELSE UNCHANGED <<kLive, kTracked>>
  /\ kQueued' = FALSE
  /\ LET read == mReads = "b" \/ nInState \/ noted \/ fNoted \/ kInState
                 \/ (RegistryRead /\ kTracked')
     IN bLive' = (bLive /\ ReaderCheck /\ read)
  /\ cleaned' = TRUE
  /\ UNCHANGED <<aAt, mReads, mDone, nLive, nInState, nDone, noted, queued, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED <<kInState, kDone, xLive, xDone, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED tVars

\* An interrupted pass's cleanup sends nothing: a queued K stays live, noted as left.
CleanupInterrupted ==
  /\ intr /\ ~cleaned
  /\ kTracked' = (kTracked \/ (kQueued /\ RegistryComplete))
  /\ kQueued' = FALSE
  /\ cleaned' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED <<kLive, kInState, kDone, xLive, xDone, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED tVars

Interrupt ==
  /\ ~intr /\ ~cleaned /\ ~crashed
  /\ intr' = TRUE
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed>>
  /\ UNCHANGED kVars
  /\ UNCHANGED tVars

StepK ==
  /\ ~kDone /\ ~cleaned /\ ~intr
  /\ \/ kLive' = FALSE /\ kTracked' = FALSE /\ kQueued' = FALSE
     \/ kLive' = TRUE /\ kTracked' = TRUE /\ kQueued' = FALSE
     \/ kLive' = TRUE /\ kTracked' = (SeedRegistry /\ kTracked) /\ kQueued' = TRUE
  /\ kInState' = FALSE /\ kDone' = TRUE
  /\ UNCHANGED <<xLive, xDone, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* The environment's move: a leave-live site that writes no registry entry.
LeaveLiveUntracked ==
  /\ ~RegistryComplete /\ ~kDone /\ ~cleaned /\ ~intr
  /\ kLive' = TRUE /\ kTracked' = (SeedRegistry /\ kTracked) /\ kInState' = FALSE /\ kDone' = TRUE
  /\ UNCHANGED <<xLive, xDone, kQueued, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* The step, its interrupt flush, or the wait after the cleanup: a queued K makes it wait
\* (QueuedRead), never send.  After a crash the re-run knows K only from the journal.
StepX ==
  /\ ~xDone /\ kDone
  /\ kQueued => (intr /\ ~QueuedRead)
  /\ xLive' = (xLive /\ (kInState \/ (RegistryRead /\ kTracked /\ KnowsKReads)))
  /\ xDone' = TRUE
  /\ UNCHANGED <<kLive, kInState, kTracked, kDone, kQueued, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* U's revert replaces it inside the provider's update(), which deletes U's copy u that K reads.
\* The rollback's replace hook asks the delete gate first (InUpdateRead); it cannot wait, so a
\* held u is kept.
StepU ==
  /\ ~uDone /\ kDone
  /\ uLive' = (uLive /\ (kInState \/ (InUpdateRead /\ (kTracked \/ kQueued) /\ KnowsKReads)))
  /\ uDone' = TRUE
  /\ UNCHANGED <<kLive, kInState, kTracked, kDone, kQueued, xLive, xDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* Two notes of one copy (the same logical id, id and type) become one entry.
RegMerge ==
  /\ cleaned
  /\ \E a \in reg, b \in reg :
       /\ a.name = "Z1" /\ b.name = "Z2"
       /\ reg' = (reg \ {a, b}) \cup {Merged}
  /\ UNCHANGED <<live, regDone, heldBy, wReadsZ, wNeedle, y2ReadsZ>>
  /\ UNCHANGED <<kLive, kInState, kTracked, kDone, xLive, xDone, kQueued, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* The second machine, once the cleanup is over: a delete the gate sends or holds.  A sent one
\* lands (retiring every entry it matches) or fails (nothing leaves).
RegDelete ==
  /\ cleaned
  /\ \E t \in Targets :
       /\ t \notin regDone
       /\ \A u \in Targets : u.ord < t.ord => u \in regDone
       /\ regDone' = regDone \cup {t}
       /\ LET holders == {e \in reg : e.res \in live /\ Reads(e, t)}
          IN IF holders # {}
               THEN /\ heldBy' = heldBy \cup {<<e.name, t.lid>> : e \in holders}
                    /\ UNCHANGED <<live, reg>>
               ELSE /\ UNCHANGED heldBy
                    /\ \/ live' = live \ {t.res} /\ reg' = {e \in reg : ~Match(e, t)}
                       \/ UNCHANGED <<live, reg>>
  /\ UNCHANGED <<wReadsZ, wNeedle, y2ReadsZ>>
  /\ UNCHANGED <<kLive, kInState, kTracked, kDone, xLive, xDone, kQueued, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* A path that takes K's entry out without a confirmed delete (RemoveUnconfirmed).
RemoveTracked ==
  /\ RemoveUnconfirmed /\ kLive /\ kTracked /\ ~cleaned
  /\ kTracked' = FALSE
  /\ UNCHANGED <<kLive, kInState, kDone, xLive, xDone, kQueued, uLive, uDone, kPopped, kReseeded, crash2>>
  /\ UNCHANGED mVars
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED tVars

\* T's rolled-back CREATE: the gate sends its delete unless F's attempt-reads entry holds it.
StepT ==
  /\ ~tDone
  /\ tLive' = (tLive /\ fHolds) /\ tDone' = TRUE
  /\ UNCHANGED fHolds
  /\ UNCHANGED <<aAt, bLive, mReads, mDone, nLive, nInState, nDone, noted, queued, cleaned, nSeg,
                 fAt, fDone, fNoted, fSeg, crashed, intr>>
  /\ UNCHANGED kVars

Done == cleaned /\ regDone = Targets /\ UNCHANGED vars

Next == StepN \/ StepF \/ StepM \/ Crash \/ CrashQueued \/ PopKCrash \/ RevertA \/ Cleanup \/ StepK \/ LeaveLiveUntracked
        \/ StepX \/ StepU \/ Interrupt \/ CleanupInterrupted \/ RemoveTracked \/ RegDelete \/ RegMerge \/ StepT
        \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepN) /\ WF_vars(StepF) /\ WF_vars(StepM)
        /\ WF_vars(RevertA) /\ WF_vars(Cleanup) /\ WF_vars(StepK \/ LeaveLiveUntracked)
        /\ WF_vars(CleanupInterrupted)

TypeOK ==
  /\ aAt \in {"a", "b"} /\ bLive \in BOOLEAN /\ mReads \in {"a", "b"} /\ mDone \in BOOLEAN
  /\ nLive \in BOOLEAN /\ nInState \in BOOLEAN /\ nDone \in BOOLEAN /\ noted \in BOOLEAN
  /\ queued \in BOOLEAN /\ cleaned \in BOOLEAN /\ nSeg \in {"same", "newer"}
  /\ fAt \in {"a", "b"} /\ fDone \in BOOLEAN /\ fNoted \in BOOLEAN /\ fSeg \in {"same", "newer"}
  /\ crashed \in BOOLEAN
  /\ kLive \in BOOLEAN /\ kInState \in BOOLEAN /\ kTracked \in BOOLEAN /\ kDone \in BOOLEAN
  /\ xLive \in BOOLEAN /\ xDone \in BOOLEAN /\ kQueued \in BOOLEAN /\ intr \in BOOLEAN
  /\ uLive \in BOOLEAN /\ uDone \in BOOLEAN /\ kPopped \in BOOLEAN
  /\ kReseeded \in BOOLEAN /\ crash2 \in BOOLEAN
  /\ live \subseteq {"z", "r1", "r2", "s", "l", "w", "v", "zr", "q"}
  /\ reg \subseteq Entries(TRUE) \cup Entries(FALSE) \cup {Merged} /\ y2ReadsZ \in BOOLEAN
  /\ regDone \subseteq Targets /\ wReadsZ \in BOOLEAN /\ wNeedle \in BOOLEAN
  /\ tLive \in BOOLEAN /\ tDone \in BOOLEAN /\ fHolds \in BOOLEAN

\* NoReaderOnDeletedId (#9470, #9515): b is never deleted while a live reader names it.
NoReaderOnDeletedId == ~bLive => mReads # "b" /\ ~nLive /\ fAt # "b" /\ ~kLive
\* NoDeleteUnderReader (#9651): X's new copy is never deleted while K, live, reads it.
NoDeleteUnderReader == ~xLive => ~kLive
\* NoRegistryDeleteUnderReader (#9651): no resource goes while a live copy reads it.
NoRegistryDeleteUnderReader ==
  \A r \in {"z", "s", "q"} :
    r \notin live => \A e \in Entries(y2ReadsZ) : ~(e.res \in live /\ TruthReads(e, r))
\* NoPeerDeadlock (#9651): two failed ops' copies never hold each other's delete.
NoPeerDeadlock == ~(<<"W", "V">> \in heldBy /\ <<"V", "W">> \in heldBy)
\* NoInUpdateDeleteUnderReader (#9651): nor U's copy, deleted inside a provider's update().
NoInUpdateDeleteUnderReader == ~uLive => ~kLive
\* RegistryHolds (#9651), the class: a copy live in AWS and out of state is tracked.
RegistryHolds == kLive /\ ~kInState /\ ~kQueued /\ ~crashed => kTracked
\* NoNeedlessKeep: once nothing reads b and no failed attempt is noted, the cleanup deletes it.
NoNeedlessKeep == cleaned /\ ~intr /\ mReads = "a" /\ ~nLive /\ fAt = "a" /\ ~fNoted /\ ~kLive => ~bLive
\* NoAttemptReadDeleted (#9667): T is never deleted while F's attempt, live in AWS, reads it.
NoAttemptReadDeleted == ~tLive => fAt # "b"
\* NoHeldAfterLandedRevert (#9667): once F's revert landed, nothing of its attempt holds.
NoHeldAfterLandedRevert == fDone /\ fAt = "a" => ~fHolds
Converges == <>cleaned
=============================================================================
