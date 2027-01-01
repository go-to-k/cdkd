---------------------------- MODULE CdkdTraits ----------------------------
(* cdkd's orchestration under measured AWS timing traits: three resources, one
   path per run, AWS traits chosen nondeterministically in Init.  Found #7532
   (a rollback delete refused while a consumer the rollback just deleted was
   still DELETING was surfaced as a failure, leaving the producer in AWS) and
   #7619 / #7627 (a destroy-then-create replacement deleted the old resource,
   then the replacement's create refused the template: nothing should have
   changed, the old resource was gone) and #7632 (the same, for a refusal the
   create makes after an AWS read).  #7723 (found by the traits property
   test, `deploy-traits-pbt`, which this model's per-logical-id `st`
   missed): the rollback's reversal re-creates P under a NEW physical id,
   and C's record still named the copy AWS deleted.  #7725 (the same
   property): so did the failed-op replay's re-create of a deleted old copy
   (the `rbFail` arm).

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/deploy-engine/create.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/deploy-engine/replacement/delete-first.ts
     src/deployment/deploy-engine/update-replace/recreate.ts
     src/deployment/deploy-engine/update-in-place/replace-fallback.ts
     src/deployment/rollback-executor/replay-reverse-replacement/recreate.ts
     src/provisioning/refuse-create.ts
     src/deployment/rollback-executor/plan.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-single.ts
     src/deployment/rollback-executor/replay-completed-settle.ts
     src/deployment/rollback-executor/replay-failed-replaced-deleted.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/replay-retry.ts
     src/provisioning/providers/glue/connection.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/deployment/rollback-executor/plan/failed-ops.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/delete-retry.ts
     src/cli/commands/destroy-runner/delete-dag.ts
     src/provisioning/providers/agentcore-evaluator-provider.ts
     src/deployment/retry.ts
     src/deployment/retryable-errors/fresh-principal-provenance.ts
     src/deployment/retryable-errors/dependent-release.ts

   Resources: P (producer: role / function / stream / queue), C (consumer of
   P: subscription / ESM / Version / policy user), F (a sibling whose create
   may fail hard and trigger the automatic rollback).

   Paths (one per run):
     fwd      create P, C, F (create.ts#provisionCreate engine.withRetry)        CrBudget
     rb       automatic rollback of completed CREATEs, dependents first
              (plan.ts#sortRollbackCreates), best-effort continue
              (replay-single.ts#replaySingle); each delete retried by
              deleteWithRollbackRetry (replay-orphan-delete.ts#replayDelete,
              replay-retry.ts#deleteWithRollbackRetry, budget replay-retry.ts#ROLLBACK_DELETE_RETRY_SCHEDULE)     RbDelBudget
              (3 on main; 0 = main before #7532, the `-prefix` witness)
     destroy  delete F, C, P (delete-retry.ts#REFUSAL_RETRIES 3); a failed
              delete still lets its producers run (delete-dag.ts#runDeletesInDependencyOrder)
                                                                DestroyDelBudget
     replace  a destroy-then-create replacement of P.  Every arm runs the
              same order: the replacement create's pre-flight
              (refuse-create.ts#refuseCreateBeforeDelete, in the create's
              resolved-secret scope), its read-side pre-flight
              (refuse-create.ts#refuseCreateAfterReadsBeforeDelete,
              awaited in the same scope, inside the create's inner retry),
              followed by the delete of the copy the record holds and the
              create. CloudControlProvider uses the same pre-flight to
              check sibling holders before delete-first (#8310). Arm (per run):
              deploy  delete-first.ts#replaceDeleteFirstAndRecreate, the
                      update-not-supported fallback
                      (update-in-place/replace-fallback.ts#replaceFallbackFor)
                      and `--recreate-via-*`
                      (update-replace/recreate.ts#recreateDestroyThenCreate), each
                      pre, preR, delete, create: old
                      delete one call                       DelFirstOldBudget
                      re-create retried                     DelFirstNewBudget
                      the record keeps P until the create records the new
                      copy; then C updated (update-in-place.ts#updateInPlace) UpdBudget
              rbRev   the rollback's reversal of a delete-first replacement
                      (replay-reverse-replacement/recreate.ts#recreateOldResource
                      pre and preR, delete-new-first via deleteWithRollbackRetry
                      and the record dropped in #deleteNewResourceFirst,
                      re-create #recreateAfterNewDeleted)
                                                                  RbDelBudget
                      re-create retried                     DelFirstNewBudget
                      Physical ids: every create of P mints a new one (`gen`, an
                      AWS-generated id: an association id, `sg-`); `cref` is
                      the one C's record and AWS configuration name.  The
                      arm opens with the failed forward's own delete-first
                      replacement (`fwdRep`: a new copy, C updated onto it or
                      not reached); after the re-create the replay re-points
                      C (`rp`, replay-completed.ts#sweepReaders, the
                      substitution revision-readers.ts `noteReversalMove` /
                      `readersToRepoint`), and a reversal that fails while
                      the forward's copy is still live re-points C onto that
                      copy (replay-completed.ts#runOp).          RepointReaders
                      (TRUE on main; FALSE = main before #7723, the
                      `R-7723-prefix` witness).
              rbFail  the rollback of a failed delete-first replacement:
                      the forward deleted P's old copy and its new copy's
                      create failed (`fwdFail`: no new copy, the record
                      still names the deleted id, C never reached).  The
                      failed-op replay re-creates P from the journaled
                      record under a new id
                      (replay-failed-replaced-deleted.ts#recreateFailedReplacedDeleted), notes the move
                      (#noteRecreatedOldMove), and the reader sweep
                      re-points C (`rp`, replay-completed.ts#sweepReaders, seeded by
                      `reversalUpstreams`).                 RepointRecreated
                      (TRUE on main; FALSE = main before #7725, the
                      `R-7725-prefix` witness).  No refusal fires: that
                      re-create runs no pre-flight, and the old copy is
                      already gone (the accepted risk of destroy-then-create).
                      The other half of #7725 is the rbLate arm.
              rbLate  (LateArm) #7725's other half: C is delete-first too.
                      The failed forward replaced both (`fwdLate`): P's
                      old copy deleted and a new one made (a completed op),
                      C's old copy deleted and its new create failed (a
                      failed op whose record still names the deleted copy,
                      C absent).  The rollback reverses P (delete the new
                      copy :`delOld`, re-create :`cr`, a new id), and its
                      reader sweep leaves C alone (HeldFromSweep, TRUE on
                      main: failed-ops.ts `heldFromSweep`): an in-place
                      update of C addresses a deleted copy (`rp`, refused
                      for good).  C's re-create runs after the completed
                      ops (`crLate`, failedOpsAfterCompleted), naming P's
                      re-created id.  FALSE = main before that hold, the
                      `R-7725b-prefix` witness.             LateRecreateConverges
              rbLost  #7747: C's record names a copy of P an earlier run
                      lost (`fwdLost`: P absent and unrecorded, C on its
                      lost id); a deploy creates P again (`cr`), moves C onto
                      it (`upd`) and fails; its rollback SENDS C's revert
                      (`rvLost`): AWS refuses it for good when C's old copy is
                      lost (`lostOld`), or only for now when a re-run can
                      revert C (#7736: the failure and the journal stay, the
                      created P kept for C).  SettleLost (TRUE on main,
                      replay-completed-settle.ts `settleLostCopyRevert`)
                      settles only the refusal for good; FALSE = main before
                      #7747, the `R-7747-prefix` witness: the run ends failing
                      on it, and every re-run repeats the same refusal.
                      RerunConverges
              The rollback's create-first route deletes the new copy
                      only after its create collided
                      (replay-reverse-replacement/recreate.ts#recreateOldResource),
                      so that create already passed both refusals: not a
                      destroy-then-create arm here.  The arm ends at the
                      re-create, ended = "replace": P3rb does not apply.
              PreFlight  TRUE on main (#7624 the three deploy arms, #7634 the
                         rollback arm); FALSE = main before #7624, the
                         `-prefix` witness: the create's refusal fired only
                         inside create(), after the delete.
              PreFlightReads  TRUE on main (#7632: every arm awaits the
                         provider's refuseCreateAfterReads before the
                         delete); FALSE = main before #7632, the
                         `R-7632-prefix` witness.

   AWS traits (per run):
     prop   C's create/update fails transiently while P's principal propagates
            (Bound ticks after P's create)                            trait 1
            Its LAST tick (pc = 1) is refused in a second wording: the
            role is assumable, a policy on it has not propagated yet
            (#8534: CodeBuild's "Not authorized to perform
            DescribeSecurityGroups" after "not authorized to perform:
            sts:AssumeRole"; fresh-role-patterns.ts
            FRESH_ROLE_UNNAMED_REFUSALS).  ClassifyPolicyWording TRUE on
            main; FALSE = main before #8534, the `R-8534-prefix` witness:
            the retry classifies that wording as nothing and surfaces it.
            ClassifyFreshWording: whether the wording table knows the
            refusal of the EARLIER ticks (pc > 1).  FALSE models a service
            whose wording no table lists (#8803: Ground Station's "Unable to
            validate provided Kinesis Data Stream").
            ProvenanceRetry: the deploy engine retries ANY refusal of a
            create / update of C that references a P created in this run,
            whatever its wording (retry.ts `freshPrincipalRefused`,
            fresh-principal-provenance.ts; #8803, recurrence of #8059 and
            #8534).  The rollback replay sets no provenance, so its arms
            (`rb*`) still rely on the wording.  TRUE on main; FALSE = main
            before #8803, the `R-8803-prefix` and `R-8534-prefix` witnesses.
            IndirectRef: C reaches P only through another resource (#9025: a
            gateway target refused over the role its gateway names, which
            Cloud Control reports as "Resource Handler Internal Failure").
            IndirectProvenance: that provenance follows references through
            other resources (`writtenAtReferencedBy`, `indirect`).  That the
            replayed create makes no second resource is assumed here, not
            checked: create-held-key.ts `unnamedReplayCollides` decides it
            (cloud-control-remnant-retry-8375.test.ts).  TRUE on main;
            FALSE = main before #9025, the `R-9025-prefix` witness.
            ClassifyReasonless: over an indirect reference the retry also
            needs the refusal to give no reason or to speak of permission, and it knows the handler
            framework's sentence for that ("... did not stabilize", #9946: an
            AppSync merged API's association; `isOpaqueHandlerText`).  TRUE on
            main; FALSE = main before #9946, the `R-9946-prefix` witness.
     asyncC/asyncP  a delete returns, the resource stays "deleting" Bound
            ticks, holding its name and its reference to P            trait 2
     pend   P is "pending" Bound ticks after create; C refused        trait 3
            PendingDelete: "accepted" = no resource refuses its own delete
            while pending.  Otherwise C is pending Bound ticks after its
            create too, nothing waits for it, and AWS refuses its delete
            until then (#9121: Glue testing a connection): the provider
            "waits" and re-sends (providers/glue/connection.ts
            `deleteOnceTested`), or "fails" = main before #9121, the
            `R-9121-prefix` witness.
     inuse  P's delete refused while C exists (active OR deleting)    trait 4
            ClassifyRelease: the retry knows the wording P's service refuses
            in while C is being released (dependent-release.ts
            `DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS`).  TRUE on main;
            FALSE = main before #9106 for a Resilience Hub system ("Cannot
            delete system with associated services", 2-8 s after the service's
            delete succeeded), the `R-9106-prefix` witness.
     refuse  the replacement create refuses its template before any AWS
            call, a refusal the provider mirrors in refuseCreate
            (provider.ts contract, go-to-k/cdkd#7619)                 trait 5
     refuseRead  the replacement create refuses only after an AWS read
            (an identity / holder check, a region-decided shape: #7632),
            which a synchronous, call-free refuseCreate cannot mirror; the
            read-side pre-flight (PreFlightReads) mirrors it, treating the
            copy about to be deleted as the stack's own.  Enabled by
            RefuseRead (configs R-7632, R-7632-prefix).           trait 6
     conf   a delete is refused while a SIBLING's delete of the same type is
            in flight (Bound ticks from the run's start), with an error no
            engine retry classifier matches (#7653: AgentCore Evaluator's
            `ConflictException: Concurrent Modification of Evaluator`).
            RetryConflict TRUE on main: the provider re-sends the delete
            (agentcore-evaluator-provider.ts sendDelete), budget
            ConflictBudget, whatever the engine's budget; FALSE = main
            before #7653, the `-prefix` witness: surfaced at once.  trait 7

   Time: one Tick per retry sleep (every cdkd retry sleeps >= 1 s, and the
   traits are abstracted to Bound ticks <= every non-zero budget), plus up to
   MaxEnv free env ticks between cdkd steps. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Bound, MaxEnv, CrBudget, UpdBudget, RbDelBudget, DestroyDelBudget,
          DelFirstOldBudget, DelFirstNewBudget, PreFlight, PreFlightReads,
          RefuseRead, RetryConflict, ConflictBudget, RepointReaders,
          RepointRecreated, SettleLost, LateArm, HeldFromSweep,
          ClassifyPolicyWording, ClassifyFreshWording, ProvenanceRetry,
          IndirectRef, IndirectProvenance, ClassifyReasonless,
          ClassifyRelease, PendingDelete

Res == {"P", "C", "F"}
Dep(d, r) == d = "C" /\ r = "P"

VARIABLES phase, ops, idx, att, aws, tm, pc, st, created,
          prop, asyncC, asyncP, pend, inuse, fFails,
          refuse, refuseRead, arm, conf, lostOld,
          envT, hardFails, p2bad, ended, cw, catt, gen, cref

traits == <<prop, asyncC, asyncP, pend, inuse, fFails, refuse, refuseRead, arm, conf, lostOld>>
vars == <<phase, ops, idx, att, aws, tm, pc, st, created,
          traits, envT, hardFails, p2bad, ended, cw, catt, gen, cref>>

Op(k, r) == [k |-> k, r |-> r]

Init ==
  /\ phase = "fwd"
  /\ ops = << Op("cr","P"), Op("cr","C"), Op("cr","F") >>
  /\ idx = 1 /\ att = 0
  /\ aws = [r \in Res |-> "none"] /\ tm = [r \in Res |-> 0] /\ pc = 0
  /\ st = [r \in Res |-> FALSE] /\ created = <<>>
  /\ prop \in BOOLEAN /\ asyncC \in BOOLEAN /\ asyncP \in BOOLEAN
  /\ pend \in BOOLEAN /\ inuse \in BOOLEAN /\ fFails \in BOOLEAN
  /\ refuse \in BOOLEAN
  /\ refuseRead \in IF RefuseRead THEN BOOLEAN ELSE {FALSE}
  /\ arm \in {"deploy", "rbRev", "rbFail", "rbLost"} \cup (IF LateArm THEN {"rbLate"} ELSE {})
  /\ conf \in BOOLEAN /\ cw = (IF conf THEN Bound ELSE 0) /\ catt = 0
  \* rbLost: whether C's old copy of P is lost for good (#7747) or a re-run
  \* can revert C (#7736: refused now, accepted later).
  /\ lostOld \in BOOLEAN
  /\ envT = 0 /\ hardFails = {} /\ p2bad = FALSE /\ ended = "none"
  /\ gen = 0 /\ cref = 0

Exists(r) == aws[r] \in {"pending", "active"}

\* AWS advances one tick: pending -> active, deleting -> gone, propagation done.
TickAws ==
  /\ tm' = [r \in Res |-> IF tm[r] > 0 THEN tm[r] - 1 ELSE 0]
  /\ aws' = [r \in Res |->
              IF tm[r] = 1 /\ aws[r] = "pending" THEN "active"
              ELSE IF tm[r] = 1 /\ aws[r] = "deleting" THEN "none"
              ELSE aws[r]]
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ cw' = IF cw > 0 THEN cw - 1 ELSE 0

\* Outcome of one attempt of op o: "ok", "transient" (clears on its own within
\* Bound ticks), "unmatched" (the same, in a wording the retry does not
\* classify: #8534's and #8803's pre-fix witnesses), or "perm".
AwsOutcome(o) ==
  LET r == o.r IN
  CASE o.k = "cr" /\ r = "F" -> IF fFails THEN "perm" ELSE "ok"
    [] o.k = "cr" /\ r = "P" -> IF aws["P"] = "deleting" THEN "transient"  \* name hold
                                ELSE "ok"
    [] o.k \in {"upd", "rp"} /\ r = "C" /\ ~Exists("C") -> "perm"  \* addresses a deleted copy
    [] o.k \in {"cr", "crLate", "upd", "rp"} /\ r = "C" ->
         IF aws["P"] = "pending" THEN "transient"                    \* trait 3
         ELSE IF ~Exists("P") THEN "perm"
         ELSE IF pc > 1 THEN IF ClassifyFreshWording THEN "transient" \* trait 1
                             ELSE "unmatched"
         ELSE IF pc = 1 THEN IF ClassifyPolicyWording THEN "transient" \* its policy stage
                             ELSE "unmatched"
         ELSE "ok"
    [] o.k \in {"del", "delOld"} ->
         IF aws[r] \in {"none", "deleting"} THEN "ok"                \* not found = gone
         ELSE IF r = "P" /\ inuse /\ Exists("C") THEN "perm"         \* live user
         ELSE IF r = "P" /\ inuse /\ aws["C"] = "deleting"   \* trait 4
              THEN IF ClassifyRelease THEN "transient" ELSE "unmatched"
         ELSE "ok"

\* "refused": the replacement create's own refusal, raised before its first
\* write (trait 5 before any call, trait 6 after a read), so it precedes the
\* name hold.  The pre-flight op refuses trait 5 only; the read-side
\* pre-flight op ("preR") trait 6, whose reads still see the old copy, which
\* it counts as the stack's own (so the old copy never refuses it).
Outcome(o) ==
  IF o.k \in {"fwdRep", "fwdFail", "fwdLost", "fwdLate"} THEN "ok"
  \* The revert of C is SENT; AWS refuses it, for good when the old copy is
  \* lost ("lost"), or for now when a re-run can revert C ("perm" here: past
  \* this run's budget).
  ELSE IF o.k = "rvLost" THEN IF lostOld THEN "lost" ELSE "perm"
  ELSE IF o.k = "pre" THEN IF refuse THEN "refused" ELSE "ok"
  ELSE IF o.k = "preR" THEN IF refuseRead THEN "refused" ELSE "ok"
  ELSE IF o.k = "cr" /\ phase = "replace" /\ arm \notin {"rbFail", "rbLost", "rbLate"} /\ (refuse \/ refuseRead)
    THEN "refused"
  ELSE IF o.k \in {"del", "delOld"} /\ Exists(o.r) /\ cw > 0 THEN "conflict"  \* trait 7
  ELSE IF o.k \in {"del", "delOld"} /\ aws[o.r] = "pending" /\ PendingDelete # "accepted"
    THEN "testing"
  ELSE AwsOutcome(o)

ProviderResends(out) ==
  \/ out = "conflict" /\ RetryConflict
  \/ out = "testing" /\ PendingDelete = "waits"

Budget(o) ==
  CASE phase = "fwd"     -> CrBudget
    [] phase = "rb"      -> RbDelBudget
    [] phase = "destroy" -> DestroyDelBudget
    [] phase = "replace" -> CASE o.k = "delOld" -> IF arm \in {"rbRev", "rbLate"} THEN RbDelBudget
                                                   ELSE DelFirstOldBudget
                              [] o.k \in {"cr", "crLate"} -> DelFirstNewBudget
                              [] OTHER          -> UpdBudget

SlowCreate(r) == pend /\ (r = "P" \/ (r = "C" /\ PendingDelete # "accepted"))

Apply(o) ==
  LET r == o.r IN
  CASE o.k = "cr" ->
         /\ aws' = [aws EXCEPT ![r] = IF SlowCreate(r) THEN "pending" ELSE "active"]
         /\ tm' = [tm EXCEPT ![r] = IF SlowCreate(r) THEN Bound ELSE 0]
         /\ pc' = IF r = "P" /\ prop THEN Bound ELSE pc
         /\ st' = [st EXCEPT ![r] = TRUE]
         /\ created' = IF phase = "fwd" THEN Append(created, r) ELSE created
         \* A new physical id per create of P; C's create names P's current one.
         /\ gen' = IF r = "P" THEN gen + 1 ELSE gen
         /\ cref' = IF r = "C" THEN gen ELSE cref
    [] o.k \in {"del", "delOld"} ->
         /\ IF aws[r] \in {"pending", "active"}
              THEN LET async == (r = "C" /\ asyncC) \/ (r = "P" /\ asyncP) IN
                   /\ aws' = [aws EXCEPT ![r] = IF async THEN "deleting" ELSE "none"]
                   /\ tm' = [tm EXCEPT ![r] = IF async THEN Bound ELSE 0]
              ELSE UNCHANGED <<aws, tm>>
         /\ pc' = pc
         \* rollback / destroy drop the record (replay-orphan-delete.ts#replayDelete);
         \* the deploy arms keep P's record until the re-create records the new
         \* one; the rollback's reversal drops it once the delete returns
         \* (replay-reverse-replacement/recreate.ts#deleteNewResourceFirst).
         /\ st' = IF o.k = "del" \/ (o.k = "delOld" /\ arm \in {"rbRev", "rbLate"})
                   THEN [st EXCEPT ![r] = FALSE] ELSE st
         /\ UNCHANGED <<created, gen, cref>>
    \* C's update onto P's current copy: the deploy arm's, or the replay's
    \* re-point after the reversal's re-create (#7723).
    [] o.k \in {"upd", "rp"} -> UNCHANGED <<aws, tm, pc, st, created, gen>> /\ cref' = gen
    [] o.k \in {"pre", "preR"} -> UNCHANGED <<aws, tm, pc, st, created, gen, cref>>
    \* The failed forward's delete-first replacement of P, which the rbRev arm
    \* reverses: its new copy (a new id) is live and recorded, the old one is
    \* gone; C was updated onto the new copy, or never reached.
    [] o.k = "fwdRep" -> /\ UNCHANGED <<aws, tm, pc, st, created>>
                         /\ gen' = gen + 1
                         /\ cref' \in {cref, gen + 1}
    \* The failed forward's delete-first replacement of P whose new copy's
    \* create failed (#7725): the old copy is gone, the record still names it
    \* (st unchanged), no new id was minted, C was never reached.
    [] o.k = "fwdFail" -> /\ aws' = [aws EXCEPT !["P"] = "none"]
                          /\ tm' = [tm EXCEPT !["P"] = 0]
                          /\ UNCHANGED <<pc, st, created, gen, cref>>
    \* #7747: an earlier run lost P (absent, unrecorded); C still names that
    \* copy's id (`cref` is a generation no live copy has).
    [] o.k = "fwdLost" -> /\ aws' = [aws EXCEPT !["P"] = "none"]
                          /\ tm' = [tm EXCEPT !["P"] = 0]
                          /\ st' = [st EXCEPT !["P"] = FALSE]
                          /\ UNCHANGED <<pc, created, gen, cref>>
    \* The rollback's revert of C onto the lost copy, settled (SettleLost):
    \* C stays on the created P, which is kept, recorded.
    [] o.k = "rvLost" -> UNCHANGED <<aws, tm, pc, st, created, gen, cref>>
    \* rbLate's history: P replaced (a new id), C's old copy deleted and its
    \* new create failed: C absent, its record still names the deleted copy.
    [] o.k = "fwdLate" -> /\ aws' = [aws EXCEPT !["C"] = "none"]
                          /\ tm' = [tm EXCEPT !["C"] = 0]
                          /\ gen' = gen + 1
                          /\ UNCHANGED <<pc, st, created, cref>>
    \* C's late re-create from its journaled record, naming P's current id.
    [] o.k = "crLate" -> /\ aws' = [aws EXCEPT !["C"] = "active"]
                         /\ tm' = [tm EXCEPT !["C"] = 0]
                         /\ st' = [st EXCEPT !["C"] = TRUE]
                         /\ cref' = gen
                         /\ UNCHANGED <<pc, created, gen>>

Rev(s) == [i \in 1..Len(s) |-> s[Len(s) - i + 1]]
DelOps(s) == [i \in 1..Len(s) |-> Op("del", s[i])]

\* The destroy-then-create arm's ops.  The rollback reversal ends at the
\* re-create: the rollback's other ops do not touch P.
ReplaceOps ==
  IF arm = "rbLate"
    THEN << Op("fwdLate","P"), Op("delOld","P"), Op("cr","P") >>
         \o (IF HeldFromSweep THEN << >> ELSE << Op("rp","C") >>)
         \o << Op("crLate","C") >>
  ELSE IF arm = "rbLost"
    THEN << Op("fwdLost","P"), Op("cr","P"), Op("upd","C"), Op("rvLost","C") >>
  ELSE IF arm = "rbFail"
    THEN << Op("fwdFail","P"), Op("cr","P") >>
         \o (IF RepointRecreated THEN << Op("rp","C") >> ELSE << >>)
  ELSE
  (IF arm = "rbRev" THEN << Op("fwdRep","P") >> ELSE << >>)
  \o (IF PreFlight THEN << Op("pre","P") >> ELSE << >>)
  \o (IF PreFlightReads THEN << Op("preR","P") >> ELSE << >>)
  \o << Op("delOld","P"), Op("cr","P") >>
  \o (IF arm = "deploy" THEN << Op("upd","C") >>
      ELSE IF RepointReaders THEN << Op("rp","C") >> ELSE << >>)

\* Leave a phase after a hard failure or after its last op.
NextPhaseFromFwd(failed) ==
  IF failed
    THEN /\ phase' = "rb" /\ ops' = DelOps(Rev(created')) /\ UNCHANGED ended
    ELSE \/ /\ phase' = "destroy" /\ ops' = DelOps(<< "F", "C", "P" >>) /\ UNCHANGED ended
         \/ /\ phase' = "replace" /\ ops' = ReplaceOps /\ UNCHANGED ended
         \/ /\ phase' = "done" /\ ops' = ops /\ ended' = "fwd" 

\* ProvenanceRetry: an unmatched refusal of C's write is retried like a
\* transient one when the deploy engine (the forward deploy, or its own
\* delete-first replacement) sends it and P was created in this run.
Provenance(o) ==
  /\ ProvenanceRetry
  /\ (IndirectRef => IndirectProvenance /\ ClassifyReasonless)
  /\ o.r = "C" /\ o.k \in {"cr", "crLate", "upd", "rp"}
  /\ (phase = "fwd" \/ (phase = "replace" /\ arm = "deploy"))
  /\ \E i \in DOMAIN created : created[i] = "P"

Retried(o, out) == out = "transient" \/ (out = "unmatched" /\ Provenance(o))

Step ==
  /\ phase # "done"
  /\ idx <= Len(ops)
  /\ LET o == ops[idx] IN
     LET out == Outcome(o) IN
     \* SettleLost: a refusal for good over a lost copy is settled, as done.
     \/ /\ (out = "ok" \/ (out = "lost" /\ SettleLost))
        /\ Apply(o)
        /\ att' = 0 /\ catt' = 0
        /\ UNCHANGED <<hardFails, p2bad, cw>>
        /\ IF phase = "fwd" /\ idx = Len(ops)
             THEN NextPhaseFromFwd(FALSE) /\ idx' = 1
             ELSE IF idx = Len(ops) /\ phase # "fwd"
               THEN phase' = "done" /\ ended' = phase /\ idx' = idx + 1 /\ UNCHANGED ops
               ELSE idx' = idx + 1 /\ UNCHANGED <<phase, ops, ended>>
     \/ /\ Retried(o, out) /\ att < Budget(o)              \* retry after a sleep
        /\ att' = att + 1
        /\ TickAws
        /\ UNCHANGED <<phase, ops, idx, st, created, hardFails, p2bad, ended, catt, gen, cref>>
     \/ /\ ProviderResends(out) /\ catt < ConflictBudget  \* the provider re-sends
        /\ catt' = catt + 1
        /\ TickAws
        /\ UNCHANGED <<phase, ops, idx, att, st, created, hardFails, p2bad, ended, gen, cref>>
     \/ /\ (out \in {"perm", "refused"} \/ (out = "lost" /\ ~SettleLost)
            \/ (out \in {"transient", "unmatched"} /\ (~Retried(o, out) \/ att >= Budget(o)))
            \/ (out \in {"conflict", "testing"} /\ (~ProviderResends(out) \/ catt >= ConflictBudget)))  \* surfaced
        /\ hardFails' = hardFails \cup {[ph |-> phase, op |-> o, cause |-> out]}
        /\ p2bad' = (p2bad \/ out \in {"transient", "conflict", "testing", "unmatched"})
        /\ att' = 0 /\ catt' = 0
        /\ UNCHANGED <<aws, tm, pc, st, created, cw, gen>>
        \* A reversal that fails while the forward's copy is live and recorded
        \* keeps C on that copy (#7723), never on the one AWS deleted.
        \* A refused re-point (`rp`) itself leaves C where it was, as the replay
        \* does (reported, named after it).
        /\ cref' = IF phase = "replace" /\ arm = "rbRev" /\ RepointReaders
                       /\ o.k \in {"pre", "preR", "delOld", "cr"}
                       /\ Exists("P") /\ st["P"] THEN gen ELSE cref
        /\ CASE phase = "fwd" ->
                  /\ NextPhaseFromFwd(TRUE) /\ idx' = 1
             [] phase \in {"rb", "destroy"} ->              \* best-effort: continue
                  IF idx = Len(ops) THEN phase' = "done" /\ ended' = phase /\ idx' = idx + 1 /\ UNCHANGED ops
                  ELSE idx' = idx + 1 /\ UNCHANGED <<phase, ops, ended>>
             [] phase = "replace" /\ arm = "rbLate" /\ idx < Len(ops) ->  \* the replay continues
                  idx' = idx + 1 /\ UNCHANGED <<phase, ops, ended>>
             [] phase = "replace" ->                        \* deploy fails (rollback of a
                  phase' = "done" /\ ended' = phase /\ idx' = idx /\ UNCHANGED ops
  /\ UNCHANGED <<traits, envT>>

EnvTick ==
  /\ phase # "done" /\ envT < MaxEnv
  /\ envT' = envT + 1
  /\ TickAws
  /\ UNCHANGED <<phase, ops, idx, att, st, created, traits, hardFails, p2bad, ended, catt, gen, cref>>

\* An empty op list (rollback of a run that created nothing).
Finish ==
  /\ phase \notin {"done", "fwd"} /\ idx > Len(ops)
  /\ phase' = "done" /\ ended' = phase
  /\ UNCHANGED <<ops, idx, att, aws, tm, pc, st, created, traits, envT, hardFails, p2bad, cw, catt, gen, cref>>

Done == phase = "done" /\ UNCHANGED vars

Next == Step \/ Finish \/ EnvTick \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Step) /\ WF_vars(Finish)

TypeOK ==
  /\ phase \in {"fwd", "rb", "destroy", "replace", "done"}
  /\ aws \in [Res -> {"none", "pending", "active", "deleting"}]
  /\ att \in 0..10 /\ catt \in 0..10 /\ conf \in BOOLEAN
  /\ refuse \in BOOLEAN /\ refuseRead \in BOOLEAN /\ arm \in {"deploy", "rbRev", "rbFail", "rbLost", "rbLate"}
  /\ gen \in 0..4 /\ cref \in 0..4

\* P1: at the end, everything existing in AWS is recorded.
P1 == phase = "done" => \A r \in Res : Exists(r) => st[r]
\* P2: a transient failure within its bound is never surfaced (trait 7's
\* refusal included: it clears within Bound ticks, #7653).
P2 == ~p2bad
\* DeployRefusalsRetried (#8803): no refusal of C's write that the deploy
\* engine sent while P, created in this run, propagated is surfaced, whatever
\* its wording.  Scoped to the deploy engine's arms: the rollback replay
\* carries no provenance, so there the wording table still decides (P2).
DeployRefusalsRetried ==
  \A f \in hardFails :
    ~(/\ f.cause = "unmatched" /\ f.op.r = "C"
      /\ (f.ph = "fwd" \/ (f.ph = "replace" /\ arm = "deploy")))
\* P3 (rollback): no live record references a resource the rollback deleted.
P3rb == (phase = "done" /\ ended = "rb")
          => ~(st["C"] /\ ~st["P"] /\ aws["P"] \in {"none", "deleting"})
\* P3 (destroy): a destroy reporting success leaves nothing cdkd owns.
P3destroy == (phase = "done" /\ ended = "destroy"
              /\ \A h \in hardFails : h.ph # "destroy")
               => \A r \in Res : ~Exists(r)
\* A refused replacement changed nothing: the copy the record held is still in
\* AWS and still recorded (go-to-k/cdkd#7619 / #7627; #7632 for a refusal
\* after a read, which PreFlightReads closes).  A create that fails for an AWS reason after the delete
\* (a name hold past its budget) is the accepted risk of destroy-then-create,
\* not a refusal.
RefusedReplacementKeepsOld ==
  (\E h \in hardFails : h.cause = "refused") => (Exists("P") /\ st["P"])
\* ReaderOnLiveCopy (#7723, #7725): at the end, a live C whose record stands
\* names P's live, recorded copy, never a physical id AWS deleted.  Read on
\* every path but the deploy arm's failure, which the rbRev / rbFail arms'
\* rollback reverses (that failed deploy is where they start: `fwdRep`,
\* `fwdFail`).
ReaderOnLiveCopy ==
  (phase = "done" /\ (ended # "replace" \/ arm \in {"rbRev", "rbFail", "rbLate"})
   /\ st["C"] /\ Exists("C") /\ st["P"] /\ Exists("P"))
    => cref = gen
\* RerunConverges (#7747): a rollback whose reader can never be reverted
\* (its old record names a lost copy) ends with nothing a re-run would
\* repeat, and keeps what that reader uses: P live and recorded, C on it.
RerunConverges ==
  (phase = "done" /\ ended = "replace" /\ arm = "rbLost")
    => /\ lostOld => \A h \in hardFails : h.op.k # "rvLost"
       \* A refusal a re-run can fix is never settled: it stays a failure,
       \* and the journal with it (#7736).
       /\ ~lostOld => \E h \in hardFails : h.op.k = "rvLost"
       /\ Exists("P") /\ st["P"] /\ cref = gen
\* LateRecreateConverges (#7725's other half): a rollback that re-creates a
\* failed delete-first replacement's old copy after the completed ops sends
\* nothing that copy's deleted record would refuse, and ends with C live,
\* recorded, on P's live copy.
LateRecreateConverges ==
  (phase = "done" /\ ended = "replace" /\ arm = "rbLate")
    => /\ \A h \in hardFails : h.op.k # "rp"
       /\ Exists("C") /\ st["C"] /\ cref = gen
\* P4: every path ends.
P4 == <>(phase = "done")
=============================================================================
