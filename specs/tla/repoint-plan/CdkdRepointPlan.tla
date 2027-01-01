---------------------------- MODULE CdkdRepointPlan ----------------------------
(* `cdkd rollback`'s plan against its run, for the readers a reversal re-points.
   X was replaced by the failed deploy (old copy o, new copy n).  Its reversal
   re-creates o's configuration under an id the plan cannot know: o again (a
   fixed name) or a fresh one.  On a fresh id the run moves every reader of o
   onto it: a reader whose op is still pending reverts with the moved value, any
   other reader is updated by the sweep.  A custom resource's update may answer
   another physical id, and the moved-id cleanup deletes the id it moved off.
   #9562: the plan modelled no re-point, so it showed a journaled reader as
   `skip — already reverted` and did not list a reader outside the journal.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/deployment/rollback-executor/replay-failed-replaced-deleted.ts
     src/deployment/rollback-executor/plan/reader-repoints.ts
     src/cli/commands/rollback/preview.ts
     src/cli/commands/rollback/preview-child.ts
     src/cli/commands/rollback/preview-holds.ts
     src/cli/commands/rollback/preview-left-live.ts
     src/cli/commands/rollback/preview-repoints.ts
     src/cli/commands/rollback/replay.ts

   Readers (resources that depend on X and name o; J is custom or a replacement):
     J  journaled, unchanged by the failed deploy, in X's segment, its op
        either still pending at X's reversal or already run (`where`), or in an
        older segment, which the run reaches with the moves carried over, or
        a failed op of X's segment (replayed, skipped or left as-is), which the
        sweep re-points like a reader outside the journal;
     U  outside the journal, custom or plain (`uKind`).
   With `where = "none"` there is no J: only U reads o.
   X's move is a completed reversal's, a failed op's re-create (whose readers
   the completed pass sweeps first, `movedUpstreams`), or an in-place revert
   minting a new revision (`origin`), which moves only pending journaled
   readers (`noteRevisionMove`), never the sweep's.  Z is a resource the run
   deletes whatever id the re-create answers, its verdict independent of the
   readers.

   The fix (reader-repoints.ts `mayMoveReaders`, `movedReaders`): the plan
   cannot know the id AWS answers, so every step that may move a value (a
   replacement, a failed op's re-create, a type whose revert mints a revision)
   seeds a set closed over recorded dependencies, the relation every run
   re-point requires (`readersToRepoint`, `withRevisionReaderProperties`).
   Each resource in it is shown as decided at run time with what its moved
   replay may send: the swept readers (PlanSweep), the journaled ops
   (PlanPending), in older segments too (PlanCarries), a failed op's resource
   swept like any reader (PlanFailedReaders), from a failed op's
   re-create (PlanFailedUpstream) or an in-place revision (PlanRevision), and
   in turn what a moved op reaches, a replacement's reversal included
   (PlanReached).  The prediction only adds lines (PlanAdditive): fed into the
   plan's own verdicts, a placeholder id made a held reader keep Z, which a
   run whose re-create answers o again deletes.

   Held, refusals and the run (#9598 review): a delete-first reversal the
   plan holds still moves its readers onto the live copy (`held`,
   replay-completed.ts `repointReaders(op, undefined)`), so a held seed counts
   (PlanHeldMoves).  An older segment the newer-reader check stops at run
   time (`refusalReal`, its reader moved; at top level it now holds the ops
   the reader reads and finishes the rest, #9469) must show that stop: once a
   move may reach a reader the plan shows it as possible and its rows' worst
   case (PlanRefusalWorstCase).  The plan's walk must never change what the run
   does or decide a refusal from its own guesses (PlanIsolated): a preview
   that marks an op the run reads (a proven-distinct verdict), or restores a
   nested child's dependencies for a row the run skips, made the run refuse
   where main passes, and the plan refuse where the run does not; the run
   drops the cross-run vouches the plan's classification noted
   (replay.ts `runRollbackReplayScoped`, `clearCrossRunVouches`).  Where main's
   check does not stop (`mainStops` false), the plan asks AWS as main does: an
   unproven answer is what the run reuses (PlanAsksAsMain).

   Refusals no move decides (`origin = "none"`: no step may move a value).
   The run's delete registry (delete-gate.ts) keeps Z while a copy it holds
   as live may read it (`gate`), so the older segment's check refuses.  The
   journal seeds some copies (a failed op's attempt or copy, a completed op's
   whose save never landed, a saved read, a listed copy); the run adds others
   only from AWS's answers (a held or kept copy, a partial replacement, a
   moved-off id).  The plan cannot know which copy reads what, only whether
   anything may be seeded (`seeded`, which every `gate` implies): then it
   shows every later delete as decided at run time and the refusal as
   possible (PlanRegistryHolds, preview-left-live.ts).  A nested child's
   newer segment its parent never replays still binds once the run pops the
   planned segment below it, whose proofs the plan folds in (`unplanned`):
   the plan holds what that segment wrote in doubt (PlanUnplannedBinds).

   Precision (#9639): the plan narrows what it shows as decided at run time to
   what a move may reach, the closure `movedReaders` computes.  K, the chain
   reader, also has a row in the older segment, whose moved replay may delete
   k; and the older segment's check may refuse from K's record alone
   (`staticRefusal`), which K's move may change (`kFlips`).  Without the
   narrowing (PlanNarrows off, #9598) every row after any move shows its
   worst case and the check shows only a possible refusal; with it, where no
   move may decide the check (MoveDecides) K's row is exact (PlanExactOutsideReach)
   and the refusal is definite (PlanDefiniteOutsideReach); where one may, the
   whole older segment is left to the run, as `moveDecides` leaves it.  A move decides the
   check through a journaled reader it reaches (a newer id or an older op) or
   a custom reader's kept copy; a move whose only reader is a plain U outside
   the journal leaves the older segment exact.  K reads a custom J, whose reach always decides the check, so
   the segment rule covers K's closure.  Narrowing too far hides a delete: a
   definite refusal whose reader a move does reach (PlanNarrowsIgnoresCheck).  A revision X mints with no reader
   (`bare-revision`) moves nothing, yet leaves X's own record unproven, so X
   stays a newer resource and the run refuses when X reads what the older
   segment changes (`selfReads`): the narrowed plan still leaves that check to
   the run (PlanSelfUnproven), as it does for a revision with readers.  A
   custom resource that moves only itself (`bare-custom`) is unproven only when
   its op completed in a newer segment (`xCompleted`), and may leave a copy a
   policy keeps, which the run checks against the older segment even with no
   newer id left (`noNewer`, `copyReads`): the plan leaves that check to the
   run too (PlanKeptCopies), and so does the kept copy of a reached custom U,
   which no set the check reads holds (PlanReaderCopies).  `noNewer` is the run's set: the plan's newer ids
   keep the mover X, so the plan never reads it.

   Witnesses (each flag off fails PlanShowsEveryDelete, PlanShowsEveryRefusal
   or RunUnchanged): PlanSweep
   (`R-sweep-prefix`), PlanPending (`R-pending-prefix`), PlanCarries
   (`R-carry-prefix`), PlanFailedUpstream (`R-failed-prefix`), PlanRevision
   (`R-revision-prefix`), PlanAdditive (`R-additive-prefix`), PlanReached
   (`R-reached-prefix`), PlanFailedReaders (`R-failedreader-prefix`),
   PlanHeldMoves (`R-held-prefix`), PlanRefusalWorstCase (`R-refusal-prefix`),
   PlanIsolated (`R-isolated-prefix`), PlanAsksAsMain (`R-asks-prefix`),
   PlanRegistryHolds (`R-registry-prefix`), PlanUnplannedBinds
   (`R-unplanned-prefix`); PlanNarrows off fails PlanExactOutsideReach
   (`R-narrow-prefix`), PlanNarrowsIgnoresCheck on fails
   PlanShowsEveryDelete (`R-check-prefix`), PlanSelfUnproven
   off fails PlanShowsEveryRefusal (`R-self-prefix`), and so does PlanKeptCopies off
   (`R-copy-prefix`) or PlanReaderCopies off (`R-readercopy-prefix`); every re-point
   flag off is main before #9562 (`R-prefix`). *)
EXTENDS Naturals, FiniteSets

CONSTANTS PlanSweep, PlanPending, PlanCarries, PlanFailedUpstream, PlanRevision, PlanAdditive,
  PlanReached, PlanFailedReaders, PlanHeldMoves, PlanRefusalWorstCase, PlanIsolated,
  PlanAsksAsMain, PlanRegistryHolds, PlanUnplannedBinds, PlanNarrows,
  PlanNarrowsIgnoresCheck, PlanSelfUnproven, PlanKeptCopies,
  PlanReaderCopies


Readers == {"J", "U"}
MovedId(r) == IF r = "J" THEN "moved-J" ELSE "moved-U"
Origins == {"completed", "failed", "revision", "bare-revision", "bare-custom", "none"}
\* The readers a move reaches: the sweep runs only after a reversal or a re-create.
Reached(o, w) ==
  (CASE o = "revision" -> {"J"} [] o \in {"none", "bare-revision", "bare-custom"} -> {}
        [] OTHER -> Readers) \ (IF w = "none" THEN {"J"} ELSE {})

VARIABLES origin, where, jKind, chain, held, refusalReal, guess, mainStops, newId, phase,
  repointed, moved, deleted, planShown, olderRefused, gate, seeded, unplanned,
  staticRefusal, kFlips, kDeletes, selfReads, copyReads, noNewer, uKind, xCompleted

vars == <<origin, where, jKind, chain, held, refusalReal, guess, mainStops, newId, phase,
  repointed, moved, deleted, planShown, olderRefused, gate, seeded, unplanned,
  staticRefusal, kFlips, kDeletes, selfReads, copyReads, noNewer, uKind, xCompleted>>
\* What the run's steps never change: the plan's inputs and the answers it cannot know.
fixed == <<origin, where, jKind, chain, held, refusalReal, guess, mainStops, gate, seeded,
  unplanned, staticRefusal, kFlips, kDeletes, selfReads, copyReads, noNewer, uKind, xCompleted>>

\* The plan's newer ids are empty: a failed-only custom X and no newer J.  The run's are then empty
\* too (`noNewer`), and the check the registry or K's record would refuse from never runs.
PlanSetEmpty == origin = "bare-custom" /\ ~xCompleted /\ where \in {"older", "failed", "none"}
\* A revision X mints leaves X's own record unproven, so X stays a newer resource; a custom X
\* only when its op completed in a newer segment (`xCompleted`): a failed-only X is in neither
\* newer-id set.
SelfUnproven(o) == o \in {"revision", "bare-revision"} \/ (o = "bare-custom" /\ xCompleted)
\* The run's own refusal of the older segment, as main's run decides it: a moved reader (with no
\* newer id, only a custom reader's kept copy), Z kept by the delete registry, or a newer child
\* segment the parent never replays.
MainRefuses ==
  (refusalReal /\ newId = "fresh" /\ "J" \in repointed /\
   (jKind = "custom" \/ (~noNewer /\ where # "failed"))) \/
  (copyReads /\ uKind = "custom" /\ "U" \in repointed) \/ (gate /\ ~noNewer) \/ unplanned \/
  (staticRefusal /\ ~("K" \in moved /\ kFlips)) \/
  (selfReads /\ ~noNewer /\ SelfUnproven(origin) /\ newId = "fresh") \/
  (copyReads /\ origin = "bare-custom" /\ newId = "fresh")
\* A plan that is not isolated may act on its guess: mark an op the run reads, or refuse.
PlanActsOnGuess(g) == ~PlanIsolated /\ g
\* Where main's plan walks the segment, it asks AWS; a plan that does not leaves the run to ask.
PlanSkipsAsk(g, ms) == ~PlanAsksAsMain /\ ~ms /\ g

\* The plan, decided before the run from what it can know: the journal and state.
Named(o, w, h) ==
  { rr \in Readers :
      /\ o \notin {"bare-revision", "bare-custom"}
      /\ (h => PlanHeldMoves)
      /\ (o = "failed" => PlanFailedUpstream)
      /\ (o = "revision" => PlanRevision)
      /\ \/ rr = "U" /\ PlanSweep
         \/ rr = "J" /\ w = "before" /\ PlanSweep
         \/ rr = "J" /\ w = "pending" /\ PlanPending
         \/ rr = "J" /\ w = "older" /\ PlanPending /\ PlanCarries
         \/ rr = "J" /\ w = "failed" /\ PlanSweep /\ PlanFailedReaders }
\* What the narrowed plan still leaves to the run's check although no move reaches a reader.
LeftToRun(o) ==
  (PlanSelfUnproven /\ SelfUnproven(o)) \/ (PlanKeptCopies /\ o = "bare-custom")
\* A move may decide the older segment's check (mayDecideNewerCheck): the plan then leaves that
\* whole segment to the run.  A reached U is in no set the check reads: only a custom U's kept
\* copy decides it.
MoveDecides(o) ==
  \* A failed-only J is in no set the check reads: only a custom J's kept copy decides it there.
  \/ "J" \in Reached(o, where) /\ ((jKind = "custom" /\ PlanReaderCopies) \/ where # "failed")
  \/ "U" \in Reached(o, where) /\ uKind = "custom" /\ PlanReaderCopies
  \/ LeftToRun(o)
\* K's older row shows its worst case (a possible delete k).
\* #9598 widened after any move, and after a revision or custom op.
KRowWorst(o) == IF PlanNarrows THEN MoveDecides(o) ELSE o # "none"
\* The plan stops at the check's refusal: nothing it does not know decides it.
Definite(o, k, c, sd, u, sr) ==
  /\ sr /\ ~sd /\ ~u
  /\ IF PlanNarrows
       THEN PlanNarrowsIgnoresCheck \/ ~MoveDecides(o)
       ELSE o = "none"
PlanShows(o, w, k, c, h, g, sd, u, sr) ==
  {"n"} \cup (IF PlanAdditive THEN {"z"} ELSE {}) \cup
  \* The older segment's delete d, and its refusal when the plan shows the worst case.
  (IF PlanActsOnGuess(g) \/ Definite(o, k, c, sd, u, sr) THEN {} ELSE {"d"}) \cup
  (IF Definite(o, k, c, sd, u, sr) THEN {"refused", "refused-definite"}
   ELSE IF (PlanRefusalWorstCase /\ o # "none" /\
            (~PlanNarrows \/ MoveDecides(o))) \/
          (PlanRegistryHolds /\ sd /\ ~PlanSetEmpty) \/
      (PlanUnplannedBinds /\ u) \/ sr
     THEN {"refused"} ELSE {}) \cup
  (IF KRowWorst(o) /\ ~Definite(o, k, c, sd, u, sr) THEN {"k"} ELSE {}) \cup
  { MovedId(r) : r \in { rr \in Named(o, w, h) : rr # "U" \/ uKind = "custom" } } \cup
  (IF "J" \in Named(o, w, h) /\ PlanReached
     THEN (IF k = "replacement" THEN {"n-J"} ELSE {}) \cup (IF c THEN {"moved-K"} ELSE {})
     ELSE {})

Init ==
  /\ origin \in Origins
  /\ where \in {"pending", "before", "older", "failed", "none"}
  /\ jKind \in {"custom", "replacement"}
  /\ chain \in BOOLEAN
  /\ held \in BOOLEAN /\ refusalReal \in BOOLEAN /\ guess \in BOOLEAN /\ mainStops \in BOOLEAN
  /\ seeded \in BOOLEAN /\ gate \in (IF seeded THEN BOOLEAN ELSE {FALSE}) /\ unplanned \in BOOLEAN
  /\ staticRefusal \in BOOLEAN /\ kFlips \in BOOLEAN /\ kDeletes \in BOOLEAN
  /\ selfReads \in BOOLEAN /\ copyReads \in BOOLEAN /\ noNewer \in BOOLEAN
  /\ uKind \in {"custom", "plain"} /\ xCompleted \in BOOLEAN
  /\ PlanSetEmpty => noNewer /\ ~staticRefusal
  \* A failed op's attempt always seeds the registry (preview-left-live.ts noteSegment).
  /\ (origin = "failed" \/ where = "failed" \/ (origin = "bare-custom" /\ ~xCompleted)) => seeded
  /\ olderRefused = FALSE
  /\ newId = "unset"
  /\ phase = "reversal"
  /\ repointed = {} /\ moved = {}
  /\ deleted = {}
  /\ planShown = PlanShows(origin, where, jKind, chain, held, guess, seeded, unplanned,
                           staticRefusal)

\* X's step: the re-create (or revision) answers o again or a fresh id; the new copy goes, and
\* so does Z, a resource the run deletes whatever X answers.
Reverse ==
  /\ phase = "reversal"
  \* A held delete-first reversal moves its readers onto the live copy it keeps.
  /\ CASE origin = "none" -> newId' = "o"
       [] held /\ origin = "completed" -> newId' = "fresh"
       [] OTHER -> newId' \in {"o", "fresh"}
  \* The registry keeps Z while a copy it holds may read it.
  /\ deleted' = deleted \cup (IF gate THEN {} ELSE {"z"}) \cup
                (IF (held /\ origin = "completed") \/ origin = "none" THEN {} ELSE {"n"})
  /\ phase' = "readers"
  /\ UNCHANGED <<fixed, repointed, moved, planShown, olderRefused>>

\* The sweep and the pending op both send the moved value; on o again, nothing moves.  A
\* replacement J's moved replay reverses it, deleting its new copy; an in-place J may mint a
\* revision, which moves K.
Repoint(r) ==
  /\ phase = "readers"
  /\ newId = "fresh"
  /\ r \in Reached(origin, where)
  /\ r \notin repointed
  /\ repointed' = repointed \cup {r}
  /\ IF r = "J" /\ jKind = "replacement" /\ where \notin {"before", "failed"}
       THEN /\ deleted' = deleted \cup {"n-J"} /\ moved' = moved
       \* Only a custom reader's replay moves it off an id the cleanup deletes, and not one a
       \* policy keeps (the copy `copyReads` reads).
       ELSE /\ \/ moved' = moved \cup
                      (IF r = "U" /\ (uKind = "plain" \/ copyReads) THEN {} ELSE {r})
               \/ moved' = moved
            /\ UNCHANGED deleted
  /\ UNCHANGED <<fixed, newId, phase, planShown, olderRefused>>

RepointK ==
  /\ phase = "readers"
  /\ chain /\ jKind = "custom" /\ "J" \in repointed /\ "K" \notin repointed
  /\ repointed' = repointed \cup {"K"}
  /\ \/ moved' = moved \cup {"K"}
     \/ moved' = moved
  /\ UNCHANGED <<fixed, newId, phase, deleted, planShown, olderRefused>>

\* After the segment (and the older one): the moved-id cleanup deletes each id moved off.
Cleanup ==
  /\ phase = "readers"
  /\ newId = "fresh" => Reached(origin, where) \subseteq repointed
  /\ (chain /\ jKind = "custom" /\ "J" \in repointed) => "K" \in repointed
  \* Then the older segment: refused by the check (as main, or from what the plan marked), else
  \* its delete d is sent.
  \* A skipped ask leaves the run to read AWS itself and decide unlike main.
  /\ LET refused == MainRefuses \/ PlanActsOnGuess(guess) \/ PlanSkipsAsk(guess, mainStops)
     IN /\ olderRefused' = refused
        /\ deleted' = deleted \cup { MovedId(r) : r \in moved \cap Readers } \cup
                      (IF "K" \in moved THEN {"moved-K"} ELSE {}) \cup
                      (IF refused THEN {} ELSE {"d"}) \cup
                      \* K's older row: its moved replay may delete k.
                      (IF ~refused /\ "K" \in moved /\ kDeletes THEN {"k"} ELSE {})
  /\ phase' = "done"
  /\ UNCHANGED <<fixed, newId, repointed, moved, planShown>>

Done == phase = "done" /\ UNCHANGED vars

Next == Reverse \/ (\E r \in Readers : Repoint(r)) \/ RepointK \/ Cleanup \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Reverse) /\ WF_vars(Cleanup) /\ WF_vars(RepointK)
          /\ \A r \in Readers : WF_vars(Repoint(r))

TypeOK ==
  /\ origin \in Origins
  /\ where \in {"pending", "before", "older", "failed", "none"}
  /\ jKind \in {"custom", "replacement"} /\ chain \in BOOLEAN
  /\ held \in BOOLEAN /\ refusalReal \in BOOLEAN /\ guess \in BOOLEAN /\ olderRefused \in BOOLEAN
  /\ mainStops \in BOOLEAN /\ gate \in BOOLEAN /\ seeded \in BOOLEAN /\ unplanned \in BOOLEAN
  /\ staticRefusal \in BOOLEAN /\ kFlips \in BOOLEAN /\ kDeletes \in BOOLEAN
  /\ selfReads \in BOOLEAN /\ copyReads \in BOOLEAN /\ noNewer \in BOOLEAN
  /\ uKind \in {"custom", "plain"} /\ xCompleted \in BOOLEAN
  /\ newId \in {"unset", "o", "fresh"}
  /\ phase \in {"reversal", "readers", "done"}
  /\ repointed \subseteq Readers \cup {"K"} /\ moved \subseteq repointed
  /\ deleted \subseteq {"n", "z", "d", "k", "n-J", "moved-J", "moved-U", "moved-K"}

\* PlanShowsEveryDelete (#9562): the plan the user confirms names every delete the run sends.
PlanShowsEveryDelete == deleted \subseteq planShown
\* PlanShowsEveryRefusal: a refusal the run meets is one the plan names.
PlanShowsEveryRefusal == olderRefused => "refused" \in planShown
\* RunUnchanged: the run decides as main does, whatever the plan computed.
RunUnchanged == phase = "done" => (olderRefused = MainRefuses)
\* PlanExactOutsideReach (#9639): where no move may decide the check, K's row shows no worst case.
PlanExactOutsideReach == ~MoveDecides(origin) => "k" \notin planShown
\* PlanDefiniteOutsideReach: a refusal whose reader no move reaches is definite.
PlanDefiniteOutsideReach ==
  (staticRefusal /\ ~seeded /\ ~unplanned /\ ~MoveDecides(origin)) =>
    "refused-definite" \in planShown
Finishes == <>(phase = "done")
=============================================================================
