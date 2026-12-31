------------------------- MODULE CdkdLiveIdentity -------------------------
(* #9741, #9445: a rollback re-run acting on a re-create link.  One logical
   id L; its oldest journal segment's op (a CREATE, a replacement or an
   in-place update) has its own copy, incarnation 1 at id P0.  Newer
   segments' reversals re-create copies of what the record held, and each
   writes a link {from, to, ident, repl}: the id it re-created from, the id
   it made, the identity the create returned (`ident`) and the identity of
   the copy it re-created (`repl`, from the op's previousState).  The
   journal unions links (`recreatedLinks[L]`): a later link from the same
   id is another hop, never one in place of the first.

   Ids recur: anyone may delete a copy and create a new incarnation under a
   freed id, between runs (`liveInc`: the incarnation AWS holds at an id,
   new on every create).  The older op acts on the copy its record names
   only when a path of links leads from its own id to it, and the path
   vouches (`vouches` in recreated-copy-vouch.ts):
     - a link this run wrote is trusted (the copy is the run's own create);
     - a carried link's last hop vouches when the record's saved identity
       equals the link's `ident`, and the provider's delete guard then finds
       that identity live at the id (`LiveCheck`; `CompareRecord` drops the
       guard);
     - a record back on P0 under a re-created incarnation acts by id, and
       only the guard stops it (`SameIdCheck`);
     - each hop's `repl` equals the previous hop's `ident` (`ChainCheck`),
       except a hop pair this run wrote, which is trusted as a whole.
   A path that does not vouch skips with a warning: nothing acts, and the
  step journals no stamp (`Refuse`; RefuseStamp, TRUE on the fix: the
  choke point reversal-stamp.ts#PendingReversalStamps refuses every stamp of
  a step that recorded a skip before its save).  A stamp tells a re-run the
  op is done (classify.ts `skip-already-done`), so FALSE, the
  `LI-9445-stamp-on-skip-prefix` witness, takes an op no step settled as
  done and no re-run reads or acts again.

   Assumed (the code paths these stand for are outside the link arm):
     - nothing reuses an id within one run: the guard is atomic with the
       act here (the provider's own waits after its guard are the residual);
     - a re-create may reuse the id it re-creates from, P0 included (a fixed
       name).  A re-create of another copy never lands on P0 (its name is
       that copy's, or a new one);
     - an AWS-minted id is never reused, so a link to one acts with no
       read: not modelled.

   Ghost: `par[n]` is the incarnation a rollback re-create n stands in for.
   NoStaleAct: whatever the op acts on through a path holding a link an
   earlier run wrote descends through `par` from its own copy, incarnation
   1.  A path of this run's links only ends at a copy this run created,
   which nothing reuses within the run.  NeverActs and NeverActsCarried (witnesses) say
   no act, and no act on a carried link, happens.

   Where each step lives: a link is RecreatedLink
   (rollback-journal-recreated-links.ts#RecreatedLink), written by a
   re-create (revision-readers.ts#noteRecreatedCopy) and unioned into the
   journal (s3-state-backend/rollback-journal.ts#addRollbackJournalEvidence,
   #carryEvidence on a pop); `Paths` and `Vouches` are
   recreated-copy-vouch.ts#vouches, the arm gate is
   classify.ts#classifyRollbackOp; `Guard` is the delete's identity check
   (recreated-copy-vouch.ts#assertCrossRunIdentitySent, from
   delete-gate.ts#gatedDeleteSend) and, for a reversal, the live read before
   it creates anything (replay-reverse-replacement.ts#replayReverseReplacement)
   and, for an in-place revert, the same read before each attempt
   (cross-run-identity-skip.ts#skipUnlessCrossRunIdentity).
   Reverse lets the state save land without the link; the code holds that
   save until the link lands (more than the model needs for NoStaleAct).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/recreated-copy-vouch.ts
     src/deployment/rollback-executor/cross-run-identity-skip.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/deployment/rollback-executor/delete-gate.ts
     src/deployment/rollback-executor/replay-reverse-replacement.ts
     src/deployment/rollback-executor/reversal-stamp.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/types/rollback-journal-recreated-links.ts *)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS LiveCheck, CompareRecord, ChainCheck, SameIdCheck, RefuseStamp,
          MaxInc, MaxRev, MaxEnv, MaxDeploys, MaxRuns

Ids == 1..3
P0 == 1
None == 0
Incs == 1..MaxInc

VARIABLES liveInc, nextInc, par, rec, hist, journal, own, running,
          runs, revs, envs, deploys, acted, actedCarried, carried, done

vars == <<liveInc, nextInc, par, rec, hist, journal, own, running,
          runs, revs, envs, deploys, acted, actedCarried, carried, done>>

Link == [from : Ids, to : Ids, ident : Incs, repl : Incs]

TypeOK ==
  /\ liveInc \in [Ids -> 0..MaxInc]
  /\ nextInc \in 1..(MaxInc + 1)
  /\ par \in [Incs -> 0..MaxInc]
  /\ rec \in (Ids \X Incs) \cup {<<None, None>>}
  /\ hist \subseteq Ids \X Incs
  /\ journal \subseteq Link
  /\ own \subseteq Link
  /\ running \in BOOLEAN
  /\ acted \subseteq Incs
  /\ actedCarried \subseteq Incs
  /\ done \in BOOLEAN

Init ==
  /\ liveInc = [p \in Ids |-> IF p = P0 THEN 1 ELSE None]
  /\ nextInc = 2
  /\ par = [n \in Incs |-> None]
  /\ rec = <<P0, 1>>
  /\ hist = {<<P0, 1>>}
  /\ journal = {}
  /\ own = {}
  /\ running = FALSE
  /\ runs = 0 /\ revs = 0 /\ envs = 0 /\ deploys = 0
  /\ acted = {}
  /\ actedCarried = {}
  /\ carried = FALSE
  /\ done = FALSE

Fresh == nextInc <= MaxInc

Put(j, l) == j \cup {l}

(* A newer deploy (journaled before the rollback): the record moves to a
   copy it creates under a free id other than P0. *)
Deploy ==
  /\ ~running /\ runs = 0 /\ deploys < MaxDeploys /\ Fresh
  /\ \E q \in Ids \ {P0} :
       /\ liveInc[q] = None
       /\ liveInc' = [liveInc EXCEPT ![q] = nextInc]
       /\ rec' = <<q, nextInc>>
       /\ hist' = hist \cup {<<q, nextInc>>}
  /\ nextInc' = nextInc + 1
  /\ deploys' = deploys + 1
  /\ UNCHANGED <<par, journal, own, running, runs, revs, envs, acted, actedCarried, carried, done>>

(* Anyone, between runs: delete what an id holds, or create a new
   incarnation under a free id. *)
EnvDelete ==
  /\ ~running /\ envs < MaxEnv
  /\ \E p \in Ids : liveInc[p] # None /\ liveInc' = [liveInc EXCEPT ![p] = None]
  /\ envs' = envs + 1
  /\ UNCHANGED <<nextInc, par, rec, hist, journal, own, running, runs, revs,
                 deploys, acted, actedCarried, carried, done>>

EnvCreate ==
  /\ ~running /\ envs < MaxEnv /\ Fresh
  /\ \E p \in Ids : liveInc[p] = None /\ liveInc' = [liveInc EXCEPT ![p] = nextInc]
  /\ nextInc' = nextInc + 1
  /\ envs' = envs + 1
  /\ UNCHANGED <<par, rec, hist, journal, own, running, runs, revs, deploys,
                 acted, actedCarried, carried, done>>

StartRun ==
  /\ ~running /\ ~done /\ runs < MaxRuns
  /\ running' = TRUE /\ runs' = runs + 1 /\ own' = {}
  /\ UNCHANGED <<liveInc, nextInc, par, rec, hist, journal, revs, envs,
                 deploys, acted, actedCarried, carried, done>>

(* A kill, or the run's end: in-run evidence is memory only. *)
Stop ==
  /\ running
  /\ running' = FALSE /\ own' = {}
  /\ UNCHANGED <<liveInc, nextInc, par, rec, hist, journal, runs, revs, envs,
                 deploys, acted, actedCarried, carried, done>>

(* A newer segment's reversal re-creates a copy the record held, F, as a new
   incarnation under a free id.  Its link PUT may be lost, and its state
   save may be lost (a kill follows). *)
Reverse ==
  /\ running /\ revs < MaxRev /\ Fresh
  /\ \E f \in hist, t \in Ids, linkLands \in BOOLEAN, saveLands \in BOOLEAN :
       /\ f # rec
       /\ liveInc[t] = None
       /\ (t = f[1] \/ t # P0)
       /\ LET l == [from |-> f[1], to |-> t, ident |-> nextInc, repl |-> f[2]]
          IN /\ liveInc' = [liveInc EXCEPT ![t] = nextInc]
             /\ par' = [par EXCEPT ![nextInc] = f[2]]
             /\ journal' = IF linkLands THEN Put(journal, l) ELSE journal
             /\ IF saveLands
                  THEN /\ rec' = <<t, nextInc>>
                       /\ hist' = hist \cup {<<t, nextInc>>}
                       /\ own' = own \cup {l}
                       /\ running' = TRUE
                  ELSE /\ UNCHANGED <<rec, hist>>
                       /\ own' = {}
                       /\ running' = FALSE
  /\ nextInc' = nextInc + 1
  /\ revs' = revs + 1
  /\ UNCHANGED <<runs, envs, deploys, acted, actedCarried, carried, done>>

Links == own \cup journal

\* A path of links from P0 to the record's id, as a sequence (no id twice).
Paths ==
  { s \in UNION { [1..n -> Links] : n \in 1..3 } :
      /\ s[1].from = P0
      /\ s[Len(s)].to = rec[1]
      /\ \A i \in 1..(Len(s) - 1) : s[i + 1].from = s[i].to
      /\ \A i, j \in 1..Len(s) : i # j => s[i].to # s[j].to }

\* The provider's delete guard: the record's identity is the one AWS holds at its id.
Guard == rec[2] = liveInc[rec[1]]

LastVouches(s) ==
  LET l == s[Len(s)] IN
    \/ l \in own
    \/ ~LiveCheck
    \/ (l.ident = rec[2] /\ (CompareRecord \/ Guard))

ChainVouches(s) ==
  ~ChainCheck \/
    \A i \in 1..(Len(s) - 1) :
      (s[i] \in own /\ s[i + 1] \in own) \/ s[i + 1].repl = s[i].ident

Carried(s) == \E i \in 1..Len(s) : s[i] \notin own

Vouches(s) == LastVouches(s) /\ ChainVouches(s)

(* The older op acts on the copy the record names (deletes it, reverses the
   replacement or reverts it in place).  Its state save may be lost: the
   record still names the id, and a re-run may act again. *)
\* A record back on the op's own id acts by id: only an identity check stands in the way, the
\* provider's delete guard or, for an in-place revert, the live identity read before it (#9445).
SelfCarried == ~\E l \in own : l.to = P0 /\ l.ident = rec[2]

MayAct(isCarried) ==
  \/ /\ rec[1] = P0 /\ rec[2] # 1
     /\ (~SameIdCheck \/ Guard)
     /\ isCarried = SelfCarried
  \/ \E s \in Paths : Vouches(s) /\ isCarried = Carried(s)

Act ==
  /\ running /\ rec[1] # None
  /\ liveInc[rec[1]] # None
  /\ \E isCarried \in BOOLEAN :
       /\ MayAct(isCarried)
       /\ acted' = acted \cup {liveInc[rec[1]]}
       /\ actedCarried' = IF isCarried THEN actedCarried \cup {liveInc[rec[1]]}
                                        ELSE actedCarried
       /\ carried' = (carried \/ isCarried)
       /\ liveInc' = [liveInc EXCEPT ![rec[1]] = None]
       /\ \E saveLands \in BOOLEAN :
            IF saveLands
              THEN /\ rec' = <<None, None>> /\ done' = TRUE /\ running' = FALSE
                   /\ own' = {}
              ELSE /\ UNCHANGED <<rec, done>> /\ running' = FALSE /\ own' = {}
  /\ UNCHANGED <<nextInc, par, hist, journal, runs, revs, envs, deploys>>

(* The step finds no path that vouches, or the identity read refuses the
   copy: it records a skip and sends nothing more (cross-run-identity-skip.ts
   #skipUnlessCrossRunIdentity); the journal is kept.  The record still on the
   op's own first copy is outside the link arm. *)
Refuse ==
  /\ running /\ rec[1] # None /\ rec # <<P0, 1>>
  /\ (liveInc[rec[1]] = None \/ ~\E c \in BOOLEAN : MayAct(c))
  /\ running' = FALSE /\ own' = {}
  /\ done' = ~RefuseStamp
  /\ UNCHANGED <<liveInc, nextInc, par, rec, hist, journal, runs, revs, envs,
                 deploys, acted, actedCarried, carried>>

Next == Deploy \/ EnvDelete \/ EnvCreate \/ StartRun \/ Stop \/ Reverse \/ Act \/ Refuse

Spec == Init /\ [][Next]_vars

RECURSIVE DescendsFrom1(_, _)
DescendsFrom1(n, k) ==
  IF n = 1 THEN TRUE
  ELSE IF k = 0 \/ n = None THEN FALSE
  ELSE IF par[n] = None THEN FALSE
  ELSE DescendsFrom1(par[n], k - 1)

NoStaleAct == \A n \in actedCarried : DescendsFrom1(n, MaxInc)

NeverActs == acted = {}

\* An op a re-run takes as done is one a step settled (#9445).
DoneSettled == done => rec = <<None, None>>

\* A witness: an act on a link an earlier run wrote is reachable.
NeverActsCarried == ~carried
=============================================================================
