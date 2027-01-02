------------------------- MODULE CdkdRollbackOrder -------------------------
(* The ORDER in which cdkd's rollback replays a failed deploy's completed
   operations, against an AWS that refuses an operation whose referent or
   grant is not in the state it needs.  Closes the class #6423 -> #7377 ->
   #7535: each was a revert that ran before the revert of a dependency it
   needed.  The automatic rollback and `cdkd rollback` share this replay.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/plan.ts
     src/deployment/rollback-executor/plan/role-policy-order.ts   #9947
     src/deployment/rollback-executor/plan/replay-order.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/plan/failed-ops.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-wave.ts              #9995
     src/deployment/rollback-executor/replay-reverse-replacement.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/unrestored-replacements.ts
     src/deployment/rollback-executor/replay-scope.ts
     src/deployment/rollback-executor/delete-first-readers.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/ready-moved-id-cleanups.ts
     src/deployment/rollback-executor/kept-until-cleanup.ts
     src/deployment/deploy-engine/dependencies.ts
     src/deployment/deploy-engine/create.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/deploy-engine/record-shape.ts
     src/deployment/deploy-engine/replacement/delete-replaced.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/analyzer/dag-builder.ts

   SCENARIO (chosen in Init, fixed for the run).  Resources 1..N; a resource
   may depend only on lower-numbered ones, so every graph is acyclic.
     kind[r]   what the deploy does to r:
       "none"     unchanged
       "inplace"  in-place UPDATE; reverted in place (classify.ts#classifyRollbackOp)
       "moved"    as "inplace", for a custom resource whose rollback Update
                  answers a new physical id: the copy it moved off (its
                  forward configuration, under its old id) stays live, queued
                  for the moved-id cleanup (replay-moved-id-cleanup.ts#queueMovedIdCleanup)
       "cfKeep"   create-first replacement, new physical id, the old copy's
                  delete deferred to the cleanup phase a failed deploy never
                  reaches (delete-replaced.ts#deleteReplacedAfterCreate 'deferred'); reversed by
                  re-adopting the old copy and deleting the new one
                  (replay-reverse-replacement.ts#replayReverseReplacement, replay-revert.ts#replayReadopt;
                  every revert here succeeds, so the #7724 guard that keeps
                  the new copy for a reader whose revert failed never fires)
       "cfGone"   create-first replacement whose old copy was deleted inline;
                  reversed by re-creating the old copy, then deleting the new
                  one -- a "renamed" reversal (plan.ts#renamedReverseReplacement), which the replay
                  may split into two steps (replay-completed.ts#replayRollbackUnbound)
       "cfGoneU"  as "cfGone", for a new copy no `supersededResources` entry can list
                  (`canRecordSuperseded`: a custom resource
                  holding a NoEcho value, an IAM inline policy): its split
                  delete cannot keep the new copy for a reader left on it
       "cfKeepGone"  as "cfKeep", but the old copy is gone by the rollback
                  (deleted out of band): the replay reads AWS
                  (replay-reverse-replacement.ts#replayReverseReplacement) and re-creates it
                  instead of re-adopting it.  With Fix8632 the op splits
                  like a renamed reversal (plan.ts#renamedReverseReplacement, replay-order.ts#orderReplaySteps):
                  its first step re-creates a gone old copy ahead of the ops
                  naming it and postpones a survivor's re-adopt to its delete
                  step (replay-completed.ts#replayRollbackUnbound); without it, one step with
                  no write ordered after it
       "tcGone", "tcKeepGone"  as "cfGone" and "cfKeepGone", for a
                  replacement that kept its physical id: a TYPE change (two
                  name spaces) or an id another property places (#3892: a
                  permission on another function).  With Fix8674 the plan
                  tells its copies apart as classify.ts's replacement check
                  does (plan.ts#renamedReverseReplacement, `recordNamesOldCopy`)
                  and orders them as their "cf" twins;
                  without it, by id alone: "tcGone" is one step re-creating
                  the old copy and deleting the new one with no delete
                  ordering ("recreateDel"), "tcKeepGone" one step with no
                  write ordered after it, as "cfKeepGone" before Fix8632
       "df"       delete-first replacement, same physical id
                  (`oldDeletedBeforeCreate`); reversed by deleting the new
                  resource, then re-creating the old one
       "pdf"      a replacement a PROVIDER runs delete-first inside its own
                  update() under a NEW physical id, whose old and new copies
                  share a uniqueness key (sns-subscription-provider.ts
                  replace(): topic + protocol + endpoint; a delete-first
                  provider whose copies differ reports nothing and stays
                  "cfGone").  With Fix8001 the provider reports
                  `oldDeletedBeforeCreate` (run-state.ts noteInPlaceUpdate,
                  called by update-in-place.ts) and the op is journaled and
                  reversed as "df" (replay-order.ts#orderReplaySteps); without it, as
                  "cfGone" (re-create the old copy, then delete the new one)
       "create"   CREATE; the rollback deletes it (plan.ts#sortRollbackCreates)
     edge[<<r, d>>] (d < r), the edge KINDS:
       "ref"     Ref / Fn::GetAtt in the old and the new template: recorded
                 in the record's `dependencies`, carries d's physical id (r at
                 version v names d's copy of version v), and holds d in use
       "refOld" / "refNew"   the same, in one template only (a property change)
       "dep"     DependsOn in both: recorded, orders only
       "depOld" / "depNew"   DependsOn in one template only (diffs NO_CHANGE
                 when nothing else changed: record-shape.ts#withTemplateDependencies)
     needs[r]  GRANT edges (the permission kind): r's OLD configuration is
               refused by AWS unless d is at its OLD configuration too (an
               event invoke config's destination needs the role policy's
               grant).  With Implicit = FALSE a grant is reachable through the
               OLD records' dependencies, possibly through unchanged records
               (#7377's mapping -> function -> policy); with Implicit = TRUE it
               may also be one only dag-builder's implicit edges order
               (dag-builder.ts#buildGraph role-policy edge: a custom resource's
               handler role, or a pipe's role since #7652): the forward
               DAG has it, no record does (record-shape.ts#extractAllDependencies).

   FORWARD.  The deploy completes changed resources in any order the DAG
   allows: a node waits for the nearest changed resources behind its NEW
   template dependencies, through unchanged ones (execute.ts#executeDeploymentBody,
   dependencies.ts#nearestMemberDependencies).  It may fail at any point; completed = any
   downward-closed set in any topological order.

   PLAN, Fix7556 = TRUE (the code on main, #7556): ONE order over every op
     kind (replay-order.ts orderReplaySteps, called by plan.ts replaySteps and
     replay-completed.ts).  Base order: UPDATE ops in reverse completion
     order, then the CREATE deletes dependents-first.  Nodes: an in-place
     revert; a re-adopt; a renamed reversal's re-create and its new copy's
     delete (two nodes); a delete-first reversal; a CREATE delete.  Edges:
       - a re-create before its own new copy's delete;
       - a WRITE (revert, re-create, delete-first reversal) after the node
         restoring each op its OLD record reaches, walking through non-ops and
         through ops with no such node (UOldDepsF, ORMembers);
       - a DELETE (re-adopt, new-copy delete, CREATE delete) after the node
         moving each op whose CURRENT record reaches it off it (nearest ops);
       each added unless it closes a cycle (dropped: none is in this space);
     then built from the END, the latest base position each time (RKahn).
     The replay's re-check before an early re-create always passes here:
     every old physical id is unique.

   PLAN, Fix7556 = FALSE (main before #7556; the `-prefix` configs).  Its
   citations below name that tree: `git show f51e8739d:<file>`.
     step 1  UPDATE ops in reverse completion order, then
       orderDeleteFirstAfterDependencies (plan at f51e8739d, #6423)     Fix6423
       orderInPlaceRevertsAfterDependencies (in-place-order@f51e8739d:44,
         #7377 with walls through unchanged records, op-reach@f51e8739d:25)  Fix7377
         as a stable topological sort (#7535 / PR #7537)            Fix7537
         -- hard pairs, soft pairs and Kahn of the in-place-order module (removed by
            #7556: the in-place-order module at f51e8739d);
            FALSE: the move-later algorithm before #7537
       then executed with `recreateAhead` (removed by #7556; #5064)
     step 2  CREATE deletes, dependents first (plan.ts sortRollbackCreates)
   Each Fix* constant FALSE is main before that fix (the `-prefix` witness);
   Fix6423 / Fix7377 / Fix7537 matter only with Fix7556 = FALSE.  Fix8001
   (#8001) chooses how a "pdf" op is journaled, under either plan.

   AWS (the refusal trait): a write of r's OLD configuration (an in-place
   revert, a re-create of the old copy) is refused unless every d its old
   configuration refers to exists (a replaced d: its OLD copy), and every d it
   needs a grant from is at its OLD configuration.  A re-create of a "pdf"
   resource's old copy is refused while its new copy is live: the two share a
   uniqueness key (SNS: `Subscription already exists with different
   attributes`).  With InUseRefusal, a
   delete of a copy some live object refers to is refused (a security group
   with ENIs); without it the delete goes through (a schedule group takes its
   schedules with it).

   Properties: NoRefusal (every replayed op succeeds in cdkd's order) and
   Restored (the stack ends in its pre-deploy state).

   FOUND, FIXED by #7556 (Fix7556; each a `Skip` name that F1.cfg .. F5.cfg
   let in, with a fix-off copy F1-prefix.cfg .. F5-prefix.cfg):
     F1  #6423's move took a delete-first reversal past the create-first
         reversal (old copy deferred) its new copy names: the re-adopt deleted
         that new copy while the delete-first one still used it.
     F2  step 2 ran after every step-1 op, so a CREATE naming a create-first
         replacement's new copy still held it when the re-adopt deleted it.
     F3  the hard pairs kept reverse completion order for EVERY reach pair, so
         an unneeded pair dropped a needed dependency (three in-place ops).
     F4  dependencies-first held only between in-place reverts and from a
         delete-first op to its DIRECT old dependencies.
     F5  a create-first replacement whose old copy is gone was re-created at
         its slot with no dependencies-first rule.
   FOUND, FIXED by #8632 (Fix8632; O3-8632.cfg lets "cfKeepGone" in, with a
   fix-off copy O3-8632-prefix.cfg): a create-first replacement whose old
   delete was deferred was ordered as a re-adopt, which writes nothing, so the
   reverts of the ops naming its old copy ran before the re-create a gone old
   copy needs, and AWS refused them (recurrence of #7556).
   FOUND, FIXED by #8674 (Fix8674; O3-8674.cfg lets "tcGone" and
   "tcKeepGone" in, with a fix-off copy O3-8674-prefix.cfg): the plan told a
   replacement's copies apart by physical id alone, so a type change that
   kept the id deleted its new copy before the readers moved off it, or
   re-created a gone deferred old copy after the readers naming it (found by
   the generated arm-order check closing #8632's class).
   FOUND, FIXED by #8001 (Fix8001; O3-8001.cfg lets "pdf" in, with a fix-off
   copy O3-8001-prefix.cfg): a provider's in-place update() that replaced the
   resource delete-first returned only `wasReplaced`, so the op was journaled
   as a create-first replacement; the rollback re-created the old copy while
   the new one held the shared key, and AWS refused it (recurrence of #4690,
   which fixed this for the replacements the ENGINE runs delete-first).
   FOUND, FIXED by #9401 (Fix9401; O3-9401.cfg lets a reversal not run
   (OutsideFail: refused for a reader whose step failed, or its re-create
   failing), with a fix-off copy O3-9401-prefix.cfg): a dependent whose OLD
   record depends on that replacement was still reverted, its configuration
   naming an old copy that was never restored (NoDanglingWrite).  The fix holds
   it (unrestored-replacements.ts#heldBehind, replay-completed.ts
   `unrestoredCopies`): it sends nothing, and its own reversal counts as not run.
   FOUND, FIXED by #9465 (Fix9465 and Fix9465Order; O3-9401.cfg and O3-9465-pdf.cfg
   check NoStrandedReader, with fix-off copies O3-9465-prefix.cfg (both off) and
   O3-9465-order-prefix.cfg (the order off)): a delete-first reversal counted only readers
   holding a copy of their own, so it deleted its new copy under an in-place
   reader whose revert had already failed.  The fix refuses that reversal
   (delete-first-readers.ts#refuseRemovingFailedReadersCopy) and orders it
   after each dependent's step moving off its new copy (replay-order.ts#orderReplaySteps),
   unless that step's write needs the re-create.
   FOUND, FIXED by #9531 (Fix9531; O3-9531.cfg lets "cfGoneU" in and checks
   NoStrandedReader, with a fix-off copy O3-9531-prefix.cfg): the split re-create
   of a "cfGoneU" reversal kept its base place ahead of a dependent's in-place
   revert that does not need it, so a failure of that revert came after the
   re-create's refusal check, and the delete step, which cannot keep the new
   copy, deleted it under the reader.  The fix orders the re-create after each
   such step (replay-order.ts#orderReplaySteps), so the failure holds it
   (delete-first-readers.ts#refuseRemovingFailedReadersCopy); a reader whose write
   needs the re-create still runs in between, and is warned of
   (delete-first-readers.ts#warnReaderOfDeletedCopy).
   With OutsideFail the replay also goes on past a failure, as the code does:
   a grant refusal fails the write, and a delete whose new copy a held or kept
   copy still reads keeps it (a split one) or is refused (the rest), so the
   new copy stays (replay-scope.ts#refuseRemovingOrphanReadersCopy).  The
   reversals the code leaves for good (a hold for a lasting copy, a skip,
   `--orphan`) are not modelled (A2): they hold the same way, and settle as a
   skip rather than a failure, which tests/unit pins.
   O3-9947.cfg, Implicit = TRUE (fixed by #9947, `Fix9947`): a grant in no
   record.  A policy names a role and the reader reaches only the role, so no
   recorded dependency orders the two (an AgentCore gateway target, its
   gateway's role and that role's policy).  The replay follows the role
   (plan/role-policy-order.ts#rolePoliciesBehind), for a policy whose reader it
   does not itself depend on.  It gives way to every other edge (`G9947` in
   Skipped): the write may not need the grant.  A standalone inline policy keeps its wall (A2).

   Assumptions:
     A1  The failed op applied nothing (`markRefusedBeforeApplying`); its own
         replay (replay-failed.ts) is not modelled.  It runs before this
         order, except a re-create of a deleted old copy whose old record
         depends on an op replaced here, or reads a secret whose revert
         regenerates it (#9096, outside this model by A2), which runs inside
         it, right after those ops' steps (plan/failed-ops.ts `failedOpsAfterCompleted`,
         replay-completed.ts `lateFailedOps`, #7725).  A custom resource whose
         handler an op here changed runs there too, right after those ops'
         steps (failed-after-completed.ts `handlerChanges`, #9329), and so does an
         Update whose role's policy an op here changed, unless its attempt may
         read the new copy of a replacement here (#9947).  An Update whose old
         record reaches in-place reverts here runs right after those, which lead
         the order with all they wait for (reverts-ahead.ts `revertsAhead`,
         #10010, CdkdFailedUpdateOrder.tla).  A skip-mismatch op
         (a record no scenario kind here produces) orders its readers after
         its step too (replay-order.ts, #7746): the replay may re-read it as
         restored and rebuild its move (CdkdSegments.tla).
     A2  No standalone inline policy (#4821 walls), no regenerated secret
         (#6591), no moved revision (#7292), no Retain, no orphan flag, no
         nested stack, no interrupt: their reorders are identities here.
     A2b Waves (#9995) wait here for plan edges and dependencies only.  What else waitsOf orders
         (one object under two ids, a slot given up and taken back, a literal name, a policy
         name, a secret's first reader) is pinned by tests/unit rollback-waves-9995.
         A step refused beside an unfinished earlier one runs again behind it (runWaveSteps):
         the same step, longer running, since what waits for it still waits.  One refused
         ahead of a failed Update runs behind it, with what waits for it
         (CdkdFailedUpdateOrder.tla).
     A3  A failed deploy journals no DELETE op: template removals run only in
         the post-success cleanup pass (execute.ts#executeDeploymentBody), and a journaled one
         classifies 'unrecoverable-delete' (classify.ts#classifyRollbackOp).
     A4  `revertReferences` is walked in ascending id order (the code walks
         the old record's dependency list order).
     A5  A delete-first reversal's delete of the new resource is never refused
         in use: the forward deleted the old one under the same references
         (for "pdf" too: its type let the forward delete the old copy while
         the readers' old configurations still named it).  An IAM user whose
         new copy holds an access key the segment created is outside it: the
         implicit key-before-user edge (unmodelled) orders that key's delete first.
     A6  A completed op's record carries the NEW template's dependencies, any
         other record its old ones (create.ts#provisionCreate; a failed deploy refreshes
         none, record-shape.ts#withTemplateDependencies). *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS N, Kinds, EdgeKinds, Implicit, InUseRefusal, Fix6423, Fix7377, Fix7537, Fix7556, Fix8001, Fix8632, Fix8674, Skip

Res == 1..N
Pairs == {p \in Res \X Res : p[2] < p[1]}
CF == {"cfKeep", "cfGone", "cfGoneU", "cfKeepGone", "tcGone", "tcKeepGone"}
\* Replaced under a new physical id: a Ref to it changes value.
NewId == CF \cup {"pdf"}
Writes == {"inplace", "moved", "cfGone", "cfGoneU", "cfKeepGone", "tcGone", "tcKeepGone", "df", "pdf"}

VARIABLES kind, edge, needs, phase, done, live, acts, pc, refused, unrun, kept, dangling
vars == <<kind, edge, needs, phase, done, live, acts, pc, refused, unrun, kept, dangling>>

\* #9401: TRUE lets a reversal not run for a reason outside the order.
OutsideFail == FALSE
OutsideFailOn == TRUE
\* #9401 fix: a write of an old record depending on such a replacement is held.
Fix9401 == TRUE
Fix9401Off == FALSE
\* #9465 fix: a delete-first reversal counts a reader whose in-place revert did not run, and
\* (Fix9465Order) runs after each dependent's step moving off its new copy.
Fix9465 == TRUE
Fix9465Off == FALSE
Fix9465Order == TRUE
Fix9465OrderOff == FALSE
\* #9641 fix: a moved-off copy is deleted before the next step once nothing live or still to
\* replay reads its id (ready-moved-id-cleanups.ts#runReadyMovedIdCleanups); else at the end.
Fix9641 == TRUE
Fix9641Off == FALSE
\* ... and (Fix9641Order) a copy's delete waits for the readers of a reader that may move off its id.
Fix9641Order == TRUE
Fix9641OrderOff == FALSE
\* #9886: TRUE gives a moved copy the id of each new copy it reads (a handler that answers the id
\* of what it works on: `autoDeleteObjects`, the bucket's name). A record of that id holds the
\* moved-off copy until its own step, whose reversal keeps the new copy.
SharedIds == FALSE
SharedIdsOn == TRUE
\* #9886 fix: a copy kept only for moved-off copies the cleanup still deletes, or for another such
\* copy, goes after the cleanup once nothing reads it (kept-until-cleanup.ts#keptUntilCleanup).
Fix9886 == TRUE
Fix9886Off == FALSE
\* #9531 fix: the split re-create of a reversal whose new copy no entry can list runs after each
\* dependent's step moving off that copy.
Fix9531 == TRUE
Fix9531Off == FALSE
\* #9947 fix: with Implicit = TRUE, a write also runs after the restore of a policy of a role its
\* old record reaches, though no record orders the two (role-policy-order.ts#rolePoliciesBehind).
Fix9947 == TRUE
Fix9947Off == FALSE
\* #9995: neighbouring in-place reverts, or neighbouring CREATE deletes, run together
\* (replay-wave.ts#waveFrom): one may take effect before an earlier one it does not wait for.
Waves == FALSE
WavesOn == TRUE
\* ... and waits for each earlier one the plan's edges or a dependency relate it to
\* (replay-wave.ts#waitsOf).
WaveWaits == TRUE
WaveWaitsOff == FALSE

\* ---------------------------------------------------------------- helpers
SetOf(s) == {s[i] : i \in DOMAIN s}
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Pos(s, x) == CHOOSE i \in DOMAIN s : s[i] = x
Rev(s) == [i \in 1..Len(s) |-> s[Len(s) - i + 1]]
RemoveAt(s, i) == SubSeq(s, 1, i - 1) \o SubSeq(s, i + 1, Len(s))
InsertAt(s, i, x) == SubSeq(s, 1, i - 1) \o <<x>> \o SubSeq(s, i, Len(s))
RECURSIVE SeqAsc(_)
SeqAsc(S) == IF S = {} THEN <<>> ELSE <<Min(S)>> \o SeqAsc(S \ {Min(S)})

\* nearestMemberDependencies (dependencies.ts#nearestMemberDependencies): the nearest members behind
\* id's dependencies, walking THROUGH non-members.  Df: [Res -> SUBSET Res].
RECURSIVE Behind(_, _, _)
Behind(d, Df, M) == IF d \in M THEN {d} ELSE UNION {Behind(e, Df, M) : e \in Df[d]}
Nearest(id, Df, M) == UNION {Behind(d, Df, M) : d \in Df[id]}
RECURSIVE Closure(_, _)
Closure(r, Df) == Df[r] \cup UNION {Closure(d, Df) : d \in Df[r]}

\* ---------------------------------------------------------------- scenario
E(r, d) == IF d < r THEN edge[<<r, d>>] ELSE "none"
OldDeps(r) == IF kind[r] = "create" THEN {}
              ELSE {d \in Res : E(r, d) \in {"ref", "refOld", "dep", "depOld"}}
NewDeps(r) == {d \in Res : E(r, d) \in {"ref", "refNew", "dep", "depNew"}}
RefOld(r) == IF kind[r] = "create" THEN {} ELSE {d \in Res : E(r, d) \in {"ref", "refOld"}}
RefNew(r) == {d \in Res : E(r, d) \in {"ref", "refNew"}}
OldDepsF == [r \in Res |-> OldDeps(r)]
Created == {r \in Res : kind[r] = "create"}
Changed == {r \in Res : kind[r] # "none"}

ValidEdges ==
  \A p \in Pairs :
    LET r == p[1]  d == p[2]  e == edge[p] IN
    /\ (kind[d] = "create" \/ kind[r] = "create") => e \in {"none", "refNew", "depNew"}
    \* a Ref that changes is a property change; a Ref to a resource replaced
    \* under a new id changes value
    /\ kind[r] = "none" => e \notin {"refOld", "refNew"}
    /\ (kind[r] = "none" /\ e = "ref") => kind[d] \notin NewId

AllowedNeeds(k) ==
  IF kind[k] \notin Writes THEN {}
  ELSE (IF Implicit THEN {d \in Res : d < k} ELSE Closure(k, OldDepsF))
         \ (Created \cup RefOld(k))
  \* (a Ref already checks a replaced d's old copy; for any other d a grant
  \* beside the Ref only adds a check the Ref's existence check implies)
RECURSIVE NeedsSpace(_)
NeedsSpace(k) == IF k = 0 THEN {<<>>}
                 ELSE {Append(f, s) : f \in NeedsSpace(k - 1), s \in SUBSET AllowedNeeds(k)}

\* The forward DAG: new template dependencies plus dag-builder's implicit edges.
FwdDepsF == [r \in Res |-> NewDeps(r) \cup (needs[r] \ Closure(r, OldDepsF))]
FwdDeps(r) == Nearest(r, FwdDepsF, Changed)

\* ---------------------------------------------------------------- records
\* A6: what the rollback reads as stateResources[id].dependencies.
CurDeps(r) == IF r \in SetOf(done) THEN NewDeps(r)
              ELSE IF kind[r] = "create" THEN {} ELSE OldDeps(r)
PrevDeps(r) == OldDeps(r)                         \* op.previousState.dependencies
RevRefs(r) == PrevDeps(r) \cup CurDeps(r)        \* plan.ts#revertReferences
\* opReach (op-reach@f51e8739d:25): an op's deps are its old and current records', a
\* non-op's its current record's.
OpReach(S, r) ==
  Nearest(r, [x \in Res |-> IF x \in S THEN PrevDeps(x) \cup CurDeps(x) ELSE CurDeps(x)], S)
\* The walls: through unchanged records since #7377, direct before it.
WallReach(S, r) == IF Fix7377 THEN OpReach(S, r) ELSE RevRefs(r)
\* Journaled with `oldDeletedBeforeCreate` (a "pdf" op only with Fix8001).
JournaledDF(r) == kind[r] = "df" \/ (kind[r] = "pdf" /\ Fix8001)
\* renamedReverseReplacement (plan.ts#renamedReverseReplacement): no oldDeletedBeforeCreate, a
\* different old id (read by the plan before #7556, which ran a deferred op as one step).
Renamed == {r \in Res : kind[r] \in {"cfGone", "cfGoneU", "tcGone"} \/ (kind[r] = "pdf" /\ ~Fix8001)}

\* ------------------------------------- orderDeleteFirstAfterDependencies
\* plan at f51e8739d: latest-first, each delete-first reversal to just after its
\* last old-record dependency (renamed ones excluded), unless an op between
\* reaches it.  Returns <<out, moved>>.
DFOne(out, op, S) ==
  IF ~JournaledDF(op) THEN <<out, FALSE>>
  ELSE
    LET deps == PrevDeps(op) \ ({op} \cup Renamed)
        F == Pos(out, op)
        Ls == {i \in 1..Len(out) : out[i] # op /\ out[i] \in deps}
        L == IF Ls = {} THEN 0 ELSE Max(Ls)
    IN IF deps = {} \/ L <= F THEN <<out, FALSE>>
       ELSE IF \E i \in (F + 1)..L : op \in WallReach(S, out[i]) THEN <<out, FALSE>>
       ELSE <<InsertAt(RemoveAt(out, F), L, op), TRUE>>
RECURSIVE DFFold(_, _, _, _)
DFFold(todo, out, moved, S) ==
  IF todo = <<>> THEN <<out, moved>>
  ELSE LET x == DFOne(out, Head(todo), S) IN DFFold(Tail(todo), x[1], moved \/ x[2], S)
RECURSIVE DFLoop(_, _, _)
DFLoop(out, pass, S) ==
  IF pass >= Len(out) THEN out
  ELSE LET x == DFFold(Rev(out), out, FALSE, S) IN
       IF x[2] THEN DFLoop(x[1], pass + 1, S) ELSE x[1]
OrderDF(ops) == IF Fix6423 THEN DFLoop(ops, 0, SetOf(ops)) ELSE ops

\* ------------------------------- orderInPlaceRevertsAfterDependencies
InPl(ops) == {r \in SetOf(ops) : kind[r] = "inplace"}
\* in-place-order@f51e8739d:64-73: an in-place op's deps are its OLD record's, any
\* other op is a wall, a non-op is walked through.
IPDepsF(ops) == [x \in Res |-> IF x \in SetOf(ops)
                                THEN (IF kind[x] = "inplace" THEN PrevDeps(x) ELSE {})
                                ELSE CurDeps(x)]
NearIP(ops, r) == Nearest(r, IPDepsF(ops), InPl(ops))

\* Main (#7537): a stable topological order.  Edges <<a, b>>: position a first.
RECURSIVE ReachFrom(_, _, _)
ReachFrom(G, seen, k) ==
  IF k = 0 THEN seen
  ELSE ReachFrom(G, seen \cup {e[2] : e \in {g \in G : g[1] \in seen}}, k - 1)
Reaches(G, a, b, n) == b \in ReachFrom(G, {a}, n)
RECURSIVE SoftFold(_, _, _)
\* in-place-order@f51e8739d:127-137: for each in-place op in input order, its nearest
\* in-place deps ascending: dep before op unless op already must precede dep.
SoftFold(ops, k, G) ==
  LET n == Len(ops) IN
  IF k >= n * n THEN G
  ELSE LET at == (k \div n) + 1
           dep == (k % n) + 1
       IN IF /\ ops[at] \in InPl(ops) /\ dep # at
             /\ ops[dep] \in NearIP(ops, ops[at])
             /\ ~Reaches(G, at, dep, n)
          THEN SoftFold(ops, k + 1, G \cup {<<dep, at>>})
          ELSE SoftFold(ops, k + 1, G)
RECURSIVE Kahn(_, _, _, _)
\* in-place-order@f51e8739d:139-154: always the earliest ready input position.
Kahn(ops, G, rem, out) ==
  IF rem = {} THEN out
  ELSE LET ready == {i \in rem : ~\E j \in rem : <<j, i>> \in G} IN
       IF ready = {} THEN ops
       ELSE Kahn(ops, G, rem \ {Min(ready)}, Append(out, ops[Min(ready)]))
OrderIPTopo(ops) ==
  LET n == Len(ops)
      S == SetOf(ops)
      IsSoft(a, b) == a \in InPl(ops) /\ b \in InPl(ops) /\ b \in NearIP(ops, a)
      \* in-place-order@f51e8739d:93-98: every reach pair, unless soft, keeps input order
      Hard == {<<IF i < Pos(ops, o) THEN i ELSE Pos(ops, o),
                 IF i < Pos(ops, o) THEN Pos(ops, o) ELSE i>> :
                 <<i, o>> \in {q \in (1..n) \X S :
                                 /\ q[2] \in OpReach(S, ops[q[1]])
                                 /\ ~IsSoft(ops[q[1]], q[2])
                                 /\ Pos(ops, q[2]) # q[1]}}
  IN Kahn(ops, SoftFold(ops, 0, Hard), 1..n, <<>>)

\* Before #7537: move an in-place revert to just after its last in-place
\* dependency, carrying the in-place reverts between that depend on it,
\* unless a staying op is a wall.
RECURSIVE Carry(_, _, _)
Carry(ops, C, BS) ==
  LET add == {o \in BS \ C : o \in InPl(ops) /\ \E c \in C : c \in NearIP(ops, o)} IN
  IF add = {} THEN C ELSE Carry(ops, C \cup add, BS)
IPOne(ops, out, op) ==
  IF op \notin InPl(ops) THEN <<out, FALSE>>
  ELSE
    LET deps == NearIP(ops, op)
        F == Pos(out, op)
        Ls == {i \in 1..Len(out) : out[i] # op /\ out[i] \in InPl(ops) /\ out[i] \in deps}
        L == IF Ls = {} THEN 0 ELSE Max(Ls)
    IN IF deps = {} \/ L <= F THEN <<out, FALSE>>
       ELSE
         LET between == SubSeq(out, F + 1, L)
             carried == Carry(ops, {op}, SetOf(between))
             staying == SelectSeq(between, LAMBDA x : x \notin carried)
             movedOps == <<op>> \o SelectSeq(between, LAMBDA x : x \in carried)
         IN IF out[L] \in carried THEN <<out, FALSE>>
            ELSE IF \E o \in SetOf(staying) : \E c \in carried :
                      \/ c \in OpReach(SetOf(ops), o)
                      \/ (o \notin InPl(ops) /\ o \in OpReach(SetOf(ops), c))
                 THEN <<out, FALSE>>
            ELSE <<SubSeq(out, 1, F - 1) \o staying \o movedOps \o SubSeq(out, L + 1, Len(out)),
                   TRUE>>
RECURSIVE IPFold(_, _, _, _)
IPFold(ops, todo, out, moved) ==
  IF todo = <<>> THEN <<out, moved>>
  ELSE LET x == IPOne(ops, out, Head(todo)) IN IPFold(ops, Tail(todo), x[1], moved \/ x[2])
RECURSIVE IPLoop(_, _, _)
IPLoop(ops, out, pass) ==
  IF pass > Len(out) THEN out
  ELSE LET x == IPFold(ops, Rev(out), out, FALSE) IN
       IF x[2] THEN IPLoop(ops, x[1], pass + 1) ELSE x[1]

OrderIP(ops) ==
  IF ~Fix7377 \/ Cardinality(InPl(ops)) < 2 THEN ops
  ELSE IF Fix7537 THEN OrderIPTopo(ops) ELSE IPLoop(ops, ops, 0)

\* ---------------------------------------------------------------- the plan
OtherOps == SelectSeq(done, LAMBDA r : kind[r] # "create")
CreateOps == SelectSeq(done, LAMBDA r : kind[r] = "create")
StepOne == OrderIP(OrderDF(Rev(OtherOps)))

Act(a, r) == [a |-> a, r |-> r]
NoAct == Act("none", 0)
RunActs(r) ==
  CASE kind[r] \in {"inplace", "moved"} -> <<Act("revert", r)>>
    [] kind[r] = "cfKeep"  -> <<Act("readopt", r)>>
    [] kind[r] \in {"cfKeepGone", "tcKeepGone"} -> <<Act("survivor", r)>>
    [] kind[r] \in {"cfGone", "cfGoneU", "tcGone"} -> <<Act("recreateOld", r), Act("delNew", r)>>
    [] kind[r] = "df"      -> <<Act("dfReverse", r)>>
    [] kind[r] = "pdf"     -> IF Fix8001 THEN <<Act("dfReverse", r)>>
                              ELSE <<Act("recreateOld", r), Act("delNew", r)>>

\* recreateAhead (replay-completed at f51e8739d): a renamed reversal re-created
\* before the first op naming it, unless its own old record names (or, since
\* #7377, reaches) an op still to revert ahead of its slot that is not renamed.
Eligible(t, st, so) ==
  /\ t \in SetOf(so) /\ t \notin st /\ t \in Renamed
  /\ ~\E id \in RevRefs(t) \cup (IF Fix7377 THEN OpReach(SetOf(so), t) ELSE {}) :
        /\ id \in SetOf(so) /\ id \notin st
        /\ Pos(so, id) < Pos(so, t) /\ id \notin Renamed
RECURSIVE RA(_, _, _, _)
RA(refs, st, as, so) ==
  IF refs = <<>> THEN <<st, as>>
  ELSE LET t == Head(refs) IN
       IF Eligible(t, st, so)
       THEN LET inner == RA(SeqAsc(RevRefs(t)), st \cup {t}, as, so) IN
            RA(Tail(refs), inner[1], Append(inner[2], Act("recreateOld", t)), so)
       ELSE RA(Tail(refs), st, as, so)
\* replay-completed at f51e8739d, the loop over stepOne: each slot; a hoisted op's slot deletes its new copy.
RECURSIVE Exec(_, _, _, _)
Exec(k, st, as, so) ==
  IF k > Len(so) THEN as
  ELSE LET op == so[k]
           pre == IF op \notin st THEN RA(SeqAsc(RevRefs(op)), st, as, so) ELSE <<st, as>>
       IN IF op \in pre[1]
          THEN Exec(k + 1, pre[1], Append(pre[2], Act("delNew", op)), so)
          ELSE Exec(k + 1, pre[1] \cup {op}, pre[2] \o RunActs(op), so)

\* sortRollbackCreates (plan.ts#sortRollbackCreates, at f51e8739d and at head):
\* levels of ops no remaining created op depends on (through other records),
\* each level in completion order.
\* The per-resource implicit delete edges it also reads (#8608) order types
\* this model's resources never have; band-recreate models that kind.
\* orderReplaySteps reads them too, for the copies its steps and delete-first reversals delete
\* (#8902), unmodelled likewise.
CDeps(r) == Nearest(r, [x \in Res |-> CurDeps(x)], SetOf(CreateOps))
RECURSIVE Levels(_)
Levels(rem) ==
  IF rem = <<>> THEN <<>>
  ELSE LET lvl == SelectSeq(rem, LAMBDA x : ~\E y \in SetOf(rem) : x \in CDeps(y)) IN
       IF lvl = <<>> THEN rem
       ELSE lvl \o Levels(SelectSeq(rem, LAMBDA x : x \notin SetOf(lvl)))

PlanBefore7556 ==
  LET cs == Levels(CreateOps) IN
  Exec(1, {}, <<>>, StepOne) \o [i \in 1..Len(cs) |-> Act("delete", cs[i])]

\* ------------------------------------------- the one replay order (#7556)
\* replay-order.ts#orderReplaySteps over plan.ts#replaySteps's base order;
\* edges replay-order.ts#orderReplaySteps (1), (3), (4); RKahn replay-order.ts#orderReplaySteps;
\* executed by replay-completed.ts#replayRollbackUnbound.
\* A deferred old delete (`oldResourceMaySurvive`): with Fix8632 a first
\* step re-creating a gone old copy ("survivorAhead") and a delete step
\* re-adopting a survivor or deleting the new copy ("survivorDel").
Deferred(r) == kind[r] \in {"cfKeep", "cfKeepGone"} \cup (IF Fix8674 THEN {"tcKeepGone"} ELSE {})
UParts(r) ==
  CASE kind[r] \in {"inplace", "moved"} -> <<"revert">>
    [] Deferred(r) /\ Fix8632 -> <<"survivorAhead", "survivorDel">>
    [] kind[r] = "cfKeep"  -> <<"readopt">>
    [] kind[r] \in {"cfKeepGone", "tcKeepGone"} -> <<"survivor">>
    [] kind[r] \in {"cfGone", "cfGoneU"} -> <<"recreateOld", "delNew">>
    [] kind[r] = "tcGone"  -> IF Fix8674 THEN <<"recreateOld", "delNew">> ELSE <<"recreateDel">>
    [] kind[r] = "df"      -> <<"dfReverse">>
    [] kind[r] = "pdf"     -> IF Fix8001 THEN <<"dfReverse">> ELSE <<"recreateOld", "delNew">>
    [] kind[r] = "create"  -> <<"delete">>
RECURSIVE UNodesOf(_)
UNodesOf(s) ==
  IF s = <<>> THEN <<>>
  ELSE [i \in 1..Len(UParts(Head(s))) |-> Act(UParts(Head(s))[i], Head(s))] \o UNodesOf(Tail(s))
UNodes == UNodesOf(Rev(OtherOps) \o Levels(CreateOps))
IsWrite(a) == a.a \in {"revert", "recreateOld", "dfReverse", "survivorAhead", "recreateDel"}  \* also restores old
IsLeaveNew(a) == a.a \in {"revert", "readopt", "delNew", "dfReverse", "delete", "survivor", "survivorDel", "recreateDel"}
IsDelete(a) == a.a \in {"readopt", "delNew", "delete", "survivor", "survivorDel"}
\* A step past which no later step of its op can keep the new copy (replay-order.ts `early`).
IsEarly(a) == a.a = "dfReverse" \/ (a.a = "recreateOld" /\ kind[a.r] = "cfGoneU")
\* The old-record walk: an op's old record, a non-op's current one; members
\* are the ops with a restoring node (replay-order.ts step 3).
UOldDepsF == [x \in Res |-> IF x \in SetOf(done) THEN PrevDeps(x) ELSE CurDeps(x)]
ORMembers == {r \in SetOf(done) : kind[r] \in Writes \/ (Deferred(r) /\ Fix8632)}
CurDepsF == [x \in Res |-> CurDeps(x)]
UEdges(ns) ==
  LET K == Len(ns)
      At(r, P(_)) == {i \in 1..K : ns[i].r = r /\ P(ns[i])}
      Intrinsic == {<<i, i + 1>> : i \in {j \in 1..K : ns[j].a \in {"recreateOld", "survivorAhead"}}}
      T1 == {<<o, i>> : <<i, o>> \in
               {q \in (1..K) \X (1..K) :
                  /\ IsWrite(ns[q[1]]) /\ IsWrite(ns[q[2]]) /\ q[1] # q[2]
                  /\ ns[q[2]].r \in Nearest(ns[q[1]].r, UOldDepsF, ORMembers)}}
      T2 == {<<l, i>> : <<i, l>> \in
               {q \in (1..K) \X (1..K) :
                  /\ IsDelete(ns[q[1]]) /\ IsLeaveNew(ns[q[2]])
                  /\ ns[q[2]].r # ns[q[1]].r
                  /\ ns[q[1]].r \in Nearest(ns[q[2]].r, CurDepsF, SetOf(done))}}
      \* An early node after each dependent's copy delete (#9393).
      T3 == {q \in (1..K) \X (1..K) :
               /\ (IsDelete(ns[q[1]]) \/ ns[q[1]].a = "dfReverse") /\ IsEarly(ns[q[2]])
               /\ ns[q[2]].r # ns[q[1]].r
               /\ ns[q[2]].r \in Nearest(ns[q[1]].r, CurDepsF, SetOf(done))}
      \* #9465, #9531: ... then after each dependent's step moving off its new copy, a revert too.
      T4 == {q \in (1..K) \X (1..K) :
               /\ IsLeaveNew(ns[q[1]]) /\ IsEarly(ns[q[2]])
               /\ IF ns[q[2]].a = "dfReverse" THEN Fix9465Order ELSE Fix9531
               /\ ns[q[2]].r # ns[q[1]].r
               /\ ns[q[2]].r \in Nearest(ns[q[1]].r, CurDepsF, SetOf(done))}
      \* #9641, the last class, so a cycle drops only these: ... and after the steps of the readers
      \* of a dependent whose revert may move it off its id (a custom resource), whose moved-off copy
      \* waits for them (replay-order.ts `readersThroughMoves`; one level here, a chain in the code).
      T5 == {<<l, i>> : <<i, l>> \in
               {q \in (1..K) \X (1..K) :
                  /\ Fix9641 /\ Fix9641Order /\ IsLeaveNew(ns[q[2]])
                  /\ (IsDelete(ns[q[1]]) \/ ns[q[1]].a = "dfReverse")
                  /\ ns[q[2]].r # ns[q[1]].r
                  /\ \E m \in SetOf(done) :
                       /\ kind[m] = "moved" /\ m # ns[q[2]].r /\ m # ns[q[1]].r
                       /\ m \in Nearest(ns[q[2]].r, CurDepsF, SetOf(done))
                       /\ ns[q[1]].r \in Nearest(m, CurDepsF, SetOf(done))}}
      \* #9947: a write after the restore of the grant only a role links it to.  The last class: the
      \* write may not need it, so a cycle drops these, never an edge that keeps a copy.
      TG == {<<o, i>> : <<i, o>> \in
               {q \in (1..K) \X (1..K) :
                  /\ Fix9947 /\ IsWrite(ns[q[1]]) /\ IsWrite(ns[q[2]])
                  /\ ns[q[2]].r \in needs[ns[q[1]].r] \ Closure(ns[q[1]].r, OldDepsF)}}
  IN <<Intrinsic, T1, T2, T3, T4, T5, TG>>
\* Each edge unless it closes a cycle, class by class; within a class the
\* edges along the base order first (replay-order.ts `flush`), each ascending.
RECURSIVE AddEach(_, _, _)
AddEach(G, S, n) ==
  IF S = {} THEN G
  ELSE LET e == CHOOSE e \in S : \A f \in S : e[1] < f[1] \/ (e[1] = f[1] /\ e[2] <= f[2])
       IN AddEach(IF Reaches(G, e[2], e[1], n) THEN G ELSE G \cup {e}, S \ {e}, n)
AddEdges(G, S, n) ==
  AddEach(AddEach(G, {e \in S : e[1] < e[2]}, n), {e \in S : e[1] > e[2]}, n)
\* Built from the end: the latest base position among the nodes whose
\* successors are all placed.
RECURSIVE RKahn(_, _, _, _)
RKahn(ns, G, rem, out) ==
  IF rem = {} THEN out
  ELSE LET ready == {i \in rem : ~\E j \in rem : <<i, j>> \in G} IN
       IF ready = {} THEN ns
       ELSE RKahn(ns, G, rem \ {Max(ready)}, <<ns[Max(ready)]>> \o out)
UGraph ==
  LET K == Len(UNodes)
      Es == UEdges(UNodes)
  IN AddEdges(AddEdges(AddEdges(AddEdges(AddEdges(AddEdges(AddEdges({}, Es[1], K), Es[2], K), Es[3], K),
                                         Es[4], K), Es[5], K), Es[6], K), Es[7], K)
UnifiedPlan == RKahn(UNodes, UGraph, 1..Len(UNodes), <<>>)

Plan == IF Fix7556 THEN UnifiedPlan ELSE PlanBefore7556

\* ---------------------------------------------------------------- AWS
\* A Ref names d's physical id: a replaced d's OLD copy must be alive, any
\* other d must exist.  A grant needs d at its OLD configuration.
WriteOk(r, lv) ==
  /\ \A d \in RefOld(r) : IF kind[d] \in NewId THEN "old" \in lv[d] ELSE lv[d] # {}
  /\ \A d \in needs[r] : "old" \in lv[d]
\* #8001: r's old and new copies share a uniqueness key, so AWS refuses a
\* re-create of the old copy while the new one is live.
KeyClash(r, lv) == kind[r] = "pdf" /\ "new" \in lv[r]
InUse(r, lv) == InUseRefusal /\ \E x \in Res \ {r} : "new" \in lv[x] /\ r \in RefNew(x)
Pre(r) == IF kind[r] = "create" THEN {} ELSE {"old"}

\* Scenario shapes a config may leave out: the shapes #7556 found (FOUND in
\* the header), each let in by its own F<k>.cfg and F<k>-prefix.cfg.
Both == [x \in Res |-> OldDeps(x) \cup NewDeps(x)]
Skipped ==
  \* F1: a delete-first replacement whose NEW copy names a create-first one.
  \/ /\ "F1" \in Skip
     /\ \E r, d \in Res : kind[r] = "df" /\ kind[d] \in CF /\ d \in RefNew(r)
  \* F2: a CREATE whose resource names a create-first replacement.
  \/ /\ "F2" \in Skip
     /\ \E r, d \in Res : kind[r] = "create" /\ kind[d] \in CF /\ d \in RefNew(r)
  \* F3: a wall pair the deletes do not need: a create-first replacement
  \* reaching an op, any op reaching a delete-first one, or an op whose nearest
  \* ops differ between the two templates.
  \/ /\ "F3" \in Skip
     /\ \/ \E r \in Res : kind[r] \in CF /\ Nearest(r, Both, Changed) # {}
        \/ \E r, x \in Res : kind[r] = "df" /\ x \in Changed /\ r \in Nearest(x, Both, Changed)
        \/ \E x \in Changed \ Created :
             Nearest(x, OldDepsF, Changed \ Created)
               # Nearest(x, [y \in Res |-> NewDeps(y)], Changed \ Created)
  \* F4: a grant held by, or reached through, a delete-first or create-first
  \* replacement, or a delete-first op's dependency behind an unchanged record.
  \/ /\ "F4" \in Skip
     /\ LET Stop == [x \in Res |-> IF kind[x] \in CF \cup {"df"} THEN {} ELSE OldDeps(x)] IN
        \/ \E r, d \in Res : kind[d] = "df" /\ d \in needs[r]
        \/ \E r \in Res : kind[r] = "df" /\ ~(needs[r] \cap Closure(r, OldDepsF) \subseteq OldDeps(r))
        \/ \E r \in Res : kind[r] = "df" /\ ~(Nearest(r, OldDepsF, Changed) \subseteq OldDeps(r))
        \/ \E r \in Res :
             ~(needs[r] \cap Closure(r, OldDepsF)
                 \subseteq OldDeps(r) \cup UNION {Closure(d, Stop) : d \in OldDeps(r)})
  \* F5: a grant to or from a create-first replacement whose old copy is gone.
  \/ /\ "F5" \in Skip
     /\ \E r, d \in Res : d \in needs[r] /\ "cfGone" \in {kind[r], kind[d]}
  \* G9947: a grant no record leads to, whose restore waits for a delete-first replacement while a
  \* reader of that one's new copy waits for the grant's reader.  The copy must outlast its reader,
  \* so the grant's edge is dropped and the write may be refused, as before #9947.  (An inline
  \* policy's own replacement is the same: state never lists its copy.  No kind here has one.)
  \/ /\ "G9947" \in Skip
     /\ LET Restore == [x \in Res |-> OldDeps(x) \cup needs[x]] IN
        \E r, d, x, y \in Res : /\ d \in needs[r] \ Closure(r, OldDepsF)
                                /\ kind[x] = "df" /\ x \in {d} \cup Closure(d, Restore)
                                /\ y = r \/ r \in Closure(y, Restore)
                                /\ \E z \in NewDeps(y) : x = z \/ x \in Closure(z, Both)

\* ---------------------------------------------------------------- spec
Init ==
  /\ kind \in [Res -> Kinds]
  /\ edge \in [Pairs -> EdgeKinds]
  /\ ValidEdges
  /\ needs \in NeedsSpace(N)
  /\ ~Skipped
  /\ phase = "deploy"
  /\ done = <<>>
  /\ live = [r \in Res |-> Pre(r)]
  /\ acts = <<>>
  /\ pc = 1
  /\ refused = NoAct
  /\ unrun = {}
  /\ kept = {}
  /\ dangling = FALSE

Complete(r) ==
  /\ phase = "deploy"
  /\ r \in Changed \ SetOf(done)
  /\ FwdDeps(r) \subseteq SetOf(done)
  /\ done' = Append(done, r)
  \* A cfKeepGone's old copy is kept by the deploy and gone by the rollback.
  /\ live' = [live EXCEPT ![r] = IF kind[r] = "cfKeep" THEN {"old", "new"} ELSE {"new"}]
  /\ UNCHANGED <<kind, edge, needs, phase, acts, pc, refused, unrun, kept, dangling>>

\* The deploy fails (or a later step does) after the ops in `done`.
Fail ==
  /\ phase = "deploy"
  /\ phase' = "replay"
  /\ acts' = Plan
  /\ UNCHANGED <<kind, edge, needs, done, live, pc, refused, unrun, kept, dangling>>

\* #9401: the steps of a reversal or revert, any of which OutsideFail may stop,
\* and those sending r's old configuration to AWS.
Reverts == {"revert", "readopt", "survivor", "recreateOld", "dfReverse", "survivorAhead",
            "recreateDel", "survivorDel"}
WritesNow(a, lv) ==
  \/ a.a \in {"revert", "recreateOld", "dfReverse", "recreateDel"}
  \/ (a.a \in {"survivor", "survivorAhead"} /\ "old" \notin lv[a.r])
Deletes == {"delNew", "readopt", "survivor", "survivorDel", "dfReverse", "delete", "recreateDel"}
\* The replacements r's old record depends on whose reversal did not run, a
\* same-id ("df") one too: its copy keeps the id, not what the old record named
\* (unrestored-replacements.ts#unrestoredAfter, #heldBehind).
HeldBy(r) == {d \in OldDeps(r) : d \in unrun /\ kind[d] \in NewId \cup {"df"}}
Held(a) == Fix9401 /\ a.a \in Reverts /\ HeldBy(a.r) # {}
Readers(r, lv) == {x \in Res \ {r} : "new" \in lv[x] /\ r \in RefNew(x)}
\* A write naming a replaced d's old copy while it is gone, which AWS takes.
Gone(r, lv) == \E d \in RefOld(r) : kind[d] \in NewId /\ "old" \notin lv[d]
GrantOk(r, lv) == \A d \in needs[r] : "old" \in lv[d]
SentOn(a) == IF a.a = "dfReverse" THEN [live EXCEPT ![a.r] = {}] ELSE live
\* Before #9465 a delete-first reversal counted only readers holding a copy of their own
\* (replay-scope.ts#refuseRemovingOrphanReadersCopy `failedCopies`), never an in-place revert.
Counted(a) == IF a.a = "dfReverse" /\ ~Fix9465 THEN {x \in Res : kind[x] # "inplace"} ELSE Res
\* A delete of a new copy that a copy left on it (not run, or kept) still reads.
\* Since #9465 a delete-first reversal refuses on ANY such reader
\* (delete-first-readers.ts#refuseRemovingFailedReadersCopy).
\* A "cfGoneU" re-create refuses on any such reader, as its delete step cannot keep the copy.
KeptBy(a) ==
  \/ /\ a.a \in Deletes /\ ~(a.a = "delNew" /\ kind[a.r] = "cfGoneU")
     /\ LET rs == Readers(a.r, live) \cap Counted(a) IN
        IF a.a = "dfReverse" /\ Fix9465 THEN rs \cap (unrun \cup kept) # {}
        ELSE rs # {} /\ rs \subseteq unrun \cup kept
  \/ /\ a.a = "recreateOld" /\ kind[a.r] = "cfGoneU"
     /\ Readers(a.r, live) \cap (unrun \cup kept) # {}
\* OutsideFail: steps the code takes in place of Step's.
Around(a) ==
  /\ OutsideFail
  /\ \/ a.r \in unrun
     \/ Held(a)
     \/ WritesNow(a, live) /\ ~GrantOk(a.r, SentOn(a))
     \/ KeptBy(a)
WOk(r, lv) == IF OutsideFail THEN GrantOk(r, lv) ELSE WriteOk(r, lv)

\* r's step sends nothing and counts as not run: held, failed or refused.
Unrun(r) ==
  /\ unrun' = unrun \cup {r} /\ pc' = pc + 1
  /\ UNCHANGED <<phase, live, refused, kept, dangling>>

\* The moved-id cleanup (replay-moved-id-cleanup.ts): r's moved-off copy, its "new" after its revert.
RevertRan(r) == \E i \in 1..(pc - 1) : i <= Len(acts) /\ acts[i] = Act("revert", r)
Queued(r, lv) == kind[r] = "moved" /\ RevertRan(r) /\ "new" \in lv[r]
\* A live copy whose configuration names r's id: a current one, or an old one sent back.
LiveReaders(r, lv) ==
  {x \in Res \ {r} : ("new" \in lv[x] /\ r \in RefNew(x)) \/ ("old" \in lv[x] /\ r \in RefOld(x))}
\* The new copies r's new configuration names, whose id a moved r answers.
SharesNew(r) == {x \in RefNew(r) : kind[x] \in NewId}
Drainable(r) ==
  /\ Queued(r, live) /\ LiveReaders(r, live) = {}
  /\ SharedIds => ~\E j \in pc..Len(acts) : acts[j].r \in SharesNew(r)
  /\ ~\E j \in pc..Len(acts) : acts[j].r # r /\ r \in RefOld(acts[j].r) \cup RefNew(acts[j].r)
RECURSIVE EndCleanup(_)
EndCleanup(lv) ==
  LET ready == {r \in Res : Queued(r, lv) /\ LiveReaders(r, lv) = {}} IN
  IF ready = {} THEN lv ELSE EndCleanup([x \in Res |-> IF x \in ready THEN lv[x] \ {"new"} ELSE lv[x]])
\* A new copy whose delete step ran and kept it.
KeepSteps == {"delNew", "readopt", "survivor", "survivorDel"}
KeptCopy(x, lv) ==
  /\ SharedIds /\ kind[x] \in NewId /\ "new" \in lv[x]
  /\ \E i \in 1..(pc - 1) : i <= Len(acts) /\ acts[i].r = x /\ acts[i].a \in KeepSteps
\* The step keeps r's new copy: only queued moved-off copies and other kept copies read it.
KeepsFor(r) ==
  /\ SharedIds /\ InUse(r, live)
  /\ \A x \in Readers(r, live) : Queued(x, live) \/ KeptCopy(x, live)
\* The cleanup and the kept copies' deletes alternate until neither can go on.
RECURSIVE Settle(_)
Settle(lv) ==
  LET c == EndCleanup(lv)
      ready == {x \in Res : KeptCopy(x, c) /\ Readers(x, c) = {}} IN
  IF ~Fix9886 \/ ready = {} THEN c
  ELSE Settle([x \in Res |-> IF x \in ready THEN c[x] \ {"new"} ELSE c[x]])
EndLive == Settle(live)
Drain ==
  /\ Fix9641 /\ phase = "replay"
  /\ \E r \in Res : Drainable(r) /\ live' = [live EXCEPT ![r] = @ \ {"new"}]
  /\ UNCHANGED <<kind, edge, needs, phase, done, acts, pc, refused, unrun, kept, dangling>>

Step ==
  /\ phase = "replay"
  /\ pc <= Len(acts) => ~Around(acts[pc])
  /\ ~(Fix9641 /\ \E r \in Res : Drainable(r))
  /\ IF pc > Len(acts)
     THEN /\ phase' = "end" /\ live' = EndLive
          /\ kept' = kept \cup {r \in Res : Queued(r, EndLive) \/ KeptCopy(r, EndLive)}
          /\ UNCHANGED <<pc, refused, unrun, dangling>>
     ELSE
       LET a == acts[pc]  r == a.r
           \* the outcome: <<ok, live after>>
           res ==
             IF a.a \in KeepSteps /\ KeepsFor(r)
             THEN <<"old" \in live[r] \/ WOk(r, live), [live EXCEPT ![r] = @ \cup {"old"}]>>
             ELSE
             CASE a.a = "revert" ->
                    <<WOk(r, live),
                      [live EXCEPT ![r] = IF kind[r] = "moved" THEN {"old", "new"} ELSE {"old"}]>>
               [] a.a = "recreateOld" ->
                    <<WOk(r, live) /\ ~KeyClash(r, live), [live EXCEPT ![r] = @ \cup {"old"}]>>
               [] a.a = "delNew" ->
                    <<~InUse(r, live), [live EXCEPT ![r] = @ \ {"new"}]>>
               [] a.a = "readopt" ->
                    <<~InUse(r, live), [live EXCEPT ![r] = {"old"}]>>
               \* The replay reads the old copy: a survivor is re-adopted,
               \* a gone one re-created and the new copy deleted at once.
               [] a.a = "survivor" ->
                    IF "old" \in live[r] THEN <<~InUse(r, live), [live EXCEPT ![r] = {"old"}]>>
                    ELSE <<WOk(r, live) /\ ~InUse(r, live), [live EXCEPT ![r] = {"old"}]>>
               \* #8674 pre-fix: re-creates the old copy and deletes the new one
               \* in one step no delete edge orders.
               [] a.a = "recreateDel" ->
                    <<WOk(r, live) /\ ~InUse(r, live), [live EXCEPT ![r] = {"old"}]>>
               [] a.a = "survivorAhead" ->
                    IF "old" \in live[r] THEN <<TRUE, live>>
                    ELSE <<WOk(r, live), [live EXCEPT ![r] = @ \cup {"old"}]>>
               [] a.a = "survivorDel" ->
                    <<~InUse(r, live), [live EXCEPT ![r] = {"old"}]>>
               [] a.a = "dfReverse" ->
                    LET gone == [live EXCEPT ![r] = {}] IN
                    <<WOk(r, gone), IF WOk(r, gone) THEN [live EXCEPT ![r] = {"old"}] ELSE gone>>
               [] a.a = "delete" ->
                    <<~InUse(r, live), [live EXCEPT ![r] = {}]>>
       IN IF res[1]
          THEN /\ live' = res[2] /\ pc' = pc + 1 /\ UNCHANGED <<phase, refused, unrun, kept>>
               /\ dangling' = (dangling \/ (OutsideFail /\ WritesNow(a, live) /\ Gone(r, live)))
          ELSE /\ refused' = a /\ phase' = "end" /\ UNCHANGED <<live, pc, unrun, kept, dangling>>
  /\ UNCHANGED <<kind, edge, needs, done, acts>>

\* #9401, OutsideFail only: the replay goes on past a step that does not run.
StepAround ==
  /\ OutsideFail
  /\ phase = "replay"
  /\ pc <= Len(acts)
  /\ LET a == acts[pc]  r == a.r IN
     \/ /\ Around(a)
        /\ IF r \in unrun
           \* A later step of a reversal that did not run: nothing.
           THEN /\ pc' = pc + 1 /\ UNCHANGED <<phase, live, refused, unrun, kept, dangling>>
           \* A split reversal's delete keeps the new copy for its reader (listed).
           ELSE IF a.a = "delNew" /\ KeptBy(a)
           THEN /\ kept' = kept \cup {r} /\ pc' = pc + 1
                /\ UNCHANGED <<phase, live, refused, unrun, dangling>>
           ELSE Unrun(r)
     \* A revert or reversal refused or failing for a reason outside the order.
     \/ /\ ~Around(a) /\ a.a \in Reverts
        /\ Unrun(r)
  /\ UNCHANGED <<kind, edge, needs, done, acts>>

NodeAt(a) == CHOOSE i \in 1..Len(UNodes) : UNodes[i] = a
\* #9995: a step of the running wave takes effect ahead of the ones before it.
WaveKind(a) == IF a.a = "revert" /\ kind[a.r] = "inplace" THEN "revert"
               ELSE IF a.a = "delete" THEN "delete" ELSE "none"
BothDepsF == [x \in Res |-> UOldDepsF[x] \cup CurDeps(x)]
Related(a, b) ==
  \/ a.r \in Closure(b.r, BothDepsF) \/ b.r \in Closure(a.r, BothDepsF)
  \/ <<NodeAt(a), NodeAt(b)>> \in UGraph \/ <<NodeAt(b), NodeAt(a)>> \in UGraph
Overtake ==
  /\ Waves
  /\ phase = "replay"
  /\ \E i \in (pc + 1)..Len(acts) :
       /\ WaveKind(acts[i]) # "none"
       /\ \A j \in pc..(i - 1) :
            /\ WaveKind(acts[j]) = WaveKind(acts[i])
            /\ WaveWaits => ~Related(acts[j], acts[i])
       /\ acts' = InsertAt(RemoveAt(acts, i), pc, acts[i])
  /\ UNCHANGED <<kind, edge, needs, done, phase, live, pc, refused, unrun, kept, dangling>>

Next == (\E r \in Res : Complete(r)) \/ Fail \/ Step \/ StepAround \/ Drain \/ Overtake

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------- properties
TypeOK ==
  /\ phase \in {"deploy", "replay", "end"}
  /\ live \in [Res -> SUBSET {"old", "new"}]
  /\ Len(done) <= N
  /\ unrun \subseteq Res /\ kept \subseteq Res /\ dangling \in BOOLEAN

\* Every replayed op succeeds when cdkd's order is followed.
NoRefusal == refused = NoAct
\* ... and the stack ends in its pre-deploy state.
Restored == (phase = "end" /\ refused = NoAct /\ unrun = {} /\ kept = {})
              => \A r \in Res : live[r] = Pre(r)
\* #9401: no write names a replaced resource's old copy while it is gone.
NoDanglingWrite == ~dangling
\* #9465, #9531: no reader left on its new copy (its step did not run) names the deleted
\* new copy of a reversal that cannot keep it (delete-first, or "cfGoneU") -- unless the plan
\* must run the reader after that reversal's early step (its write needs the re-create;
\* accepted: delete-first-readers.ts#warnReaderOfDeletedCopy).
EarlyAct(r) == IF JournaledDF(r) THEN Act("dfReverse", r) ELSE Act("recreateOld", r)
\* x's steps run after r's early step only where the plan's edges force them there.
ForcedAfter(x, r) ==
  \E i \in 1..Len(UNodes) :
    UNodes[i].r = x /\ Reaches(UGraph, NodeAt(EarlyAct(r)), i, Len(UNodes))
NoStrandedReader ==
  (phase = "end" /\ refused = NoAct /\ Fix7556) =>
    \A x, r \in Res :
      ~(/\ x \in unrun /\ "new" \in live[x] /\ r \in RefNew(x)
        /\ (JournaledDF(r) \/ kind[r] = "cfGoneU") /\ r \notin unrun /\ "new" \notin live[r]
        /\ ~ForcedAfter(x, r))
\* ... and every op whose steps all ran ends at its pre-deploy state.
RestoredOutsideUnrun ==
  (phase = "end" /\ refused = NoAct) => \A r \in Res \ (unrun \cup kept) : live[r] = Pre(r)
\* #9641: a copy's delete is refused only under a moved-off copy whose id something keeps naming
\* to the end (a reader not to be replayed, or one whose old record names it), and no moved-off
\* copy is deleted while a live copy names its id.
Future == {acts[j].r : j \in pc..Len(acts)}
Lasting(x) ==
  (LiveReaders(x, live) \ Future) \cup {y \in Future \ {x} : x \in RefOld(y)}
CopyRefusalJustified ==
  refused # NoAct => \E x \in Res : Queued(x, live) /\ refused.r \in RefNew(x) /\ Lasting(x) # {}
\* #9886: a copy the rollback keeps to the end still has a reader there.
KeptOnlyForReaders ==
  (phase = "end" /\ refused = NoAct /\ unrun = {}) =>
    \A r \in kept : LiveReaders(r, live) # {} \/ Readers(r, live) # {}
NoDeleteUnderReader ==
  \A r \in Res : (kind[r] = "moved" /\ RevertRan(r) /\ "new" \notin live[r]) => LiveReaders(r, live) = {}
=============================================================================
