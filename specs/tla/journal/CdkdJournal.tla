---------------------------- MODULE CdkdJournal ----------------------------
(* Single-writer model of cdkd's state.json / rollback-journal.json /
   create-tokens.json against AWS, with kill -9 crashes between any two steps.
   (The lock is assumed held by whoever runs: concurrent writers = #7523, out of
   scope.)  Each S3 PUT/DELETE and each AWS call is one atomic step.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/deploy-engine/deploy-flow.ts
     src/deployment/deploy-engine/deploy-flow/journal-at-start.ts
     src/deployment/deploy-engine/deploy-flow/no-change.ts
     src/deployment/deploy-engine/deploy-flow/success-settle.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/deploy-engine/execute/rollback-after-failure.ts
     src/deployment/deploy-engine/rollback/settle.ts
     src/deployment/generated-name-guard.ts
     src/deployment/prior-attempt-scope.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/plan/failed-ops.ts
     src/state/create-token-ledger.ts
     src/provisioning/providers/create-token-ledger.ts
     src/provisioning/create-token-holders.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/state/s3-state-backend/state-record.ts
     src/cli/commands/rollback/replay.ts
     src/deployment/rollback-executor/replay-delete-marks.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/cli/commands/rollback/ledger-hold.ts
     src/cli/commands/destroy-runner/ledger-only-creates.ts
     src/cli/commands/destroy-runner/under-lock.ts
     src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts
     src/cli/commands/rollback/superseded-segments.ts
     src/types/state/superseded-journal-segments.ts

   Code map (main @ 664c27275, #7524's fix merged):
     DeployStart   deploy-flow/journal-at-start.ts#settleJournalAtStart  read the journal (see J1)
                   and record the segments read (journalSegmentsAtStart)
     LedgerPut     state/create-token-ledger.ts              `sent` recorded BEFORE the create
                   (only LEDGER_TOKEN_RESOURCE_TYPES / name-adopting intents; a
                    create-by-name intent, which never lets a destroy delete its resource, is
                    create-intent/CdkdCreateIntent.tla's,
                    providers/create-token-ledger.ts#LEDGER_TOKEN_RESOURCE_TYPES,
                    generated-name-guard.ts#recordPlannedIntents) -> constant WriteAhead
     Create/Update execute/provision-node.ts (provider call; record into newResources)
     SaveState     execute.ts#saveStateAfterResource  per-resource save, async, best-effort
     Fail          execute.ts#executeDeploymentBody      a provider op fails
     FailSave      execute.ts#executeDeploymentBody  pre-rollback save of newResources
     FailJournal   execute/rollback-after-failure.ts#rollbackFailedDeploy (--no-rollback) appends a segment
                   (s3-state-backend/rollback-journal.ts#appendRollbackJournalSegment)
     FinalSave     deploy-flow.ts#doDeployWithPrefetch  success save, which stamps the segments read
                   at start as supersededJournalSegments (constant StampSuperseded)
     Settle        deploy-flow/success-settle.ts#settleSuccessfulDeploy -> rollback/settle.ts#settleJournalAfterSuccess
                   deleteRollbackJournalBestEffort -> rollback-journal.ts#deleteRollbackJournal
                   + forgetSettledCreates (success-settle.ts#settleSuccessfulDeploy; ledger-entry models the entry)
     SettleDelFail rollback/settle.ts#deleteRollbackJournalBestEffort: DeleteObject failed -> markRollbackJournalSuperseded
                   (ids only read by prior-attempt-scope.ts#unsupersededFailedOps and plan/failed-ops.ts#demoteSupersededOrphans,
                    NOT by completed-op replay)                 -> constant DeleteMayFail
     RbStart       cli/commands/rollback/replay.ts#runRollbackReplay load journal; set aside a
                   superseded segment's completed ops; newest-first loop
     RbAct         rollback-executor/plan/classify.ts#classifyRollbackOp (CREATE: delete iff state record
                   has the op's physical id), (in-place UPDATE: revert iff same id)
     RbAct         (a CREATE's delete) is preceded by the destroyUnsettled save
                   (replay-delete-marks.ts#markedReplayDelete, #9242), guarded by Reconcile;
                   a kill between the two leaves only a marker over a live row
     RbSave        replay.ts#saveState per-op state save
     RbPop         replay.ts#runRollbackReplay -> revision-readers.ts#recreatedCopiesSaver -> rollback-journal.ts#popRollbackJournalSegment;
                   the last pop of a first deploy's journal: replay.ts#runRollbackReplay -> ledger-hold.ts#removeFullyRolledBackRecord
                   (ledger first, state-record.ts#deleteState), guarded by constant LedgerGuard (#7704)
     Crash         kill -9 / power loss: process memory lost, lock left (taken over later)
     Ds*           `cdkd destroy` (#7710), only under NextD (configs P5 / P5-prefix):
                   DsDel deletes a resource the record or the journal names, and DsSave
                   is a later incremental save dropping its row; DsToken finds a create
                   only the ledger names by its token and deletes it
                   (ledger-only-creates.ts#settle), guarded by DestroyGuard;
                   DsDeleteLedger, DsDeleteJournal, DsDeleteRecord are
                   state-record.ts#deleteState's deletes, in that order (JournalFirst),
                   once ledger-only-creates.ts#ledgerOnlyCreatesKeepRecord settled every such
                   create; DsKeep ends a destroy that keeps the record. DsMark is the
                   destroyUnsettled save before the first delete (under-lock.ts, #9194),
                   and DeployStart drops each row it leaves naming a gone resource
                   (destroy-unsettled.ts#reconcileDestroyUnsettled), guarded by Reconcile.

   Abstractions: a token change -- a replacement re-created under a new create token
   with the logical id unchanged -- is not modelled: one logical id holds one token.
   A resource's properties are one number (the deploy epoch that last
   wrote it, 0 = never).  Replacement UPDATEs, nested stacks, failedOperations,
   the automatic (in-process) rollback and output failures are NOT modelled; only
   --no-rollback failures write segments.  A deploy chooses a non-empty subset of
   Res to change (CREATE if unrecorded, else in-place UPDATE).  With no failed
   ops, the ledger let-go (#7704) is modelled only for a completed CREATE the
   replay took back; the code lets go only of creates whose record it took back,
   so a failed create's re-run (no record) keeps its entry, and the journal
   crash-consistency property test (its `partial` failMode) covers that arm.

   Not modelled around #7524's fix (each named so a change there is reviewed
   against this list):
     J1 The journal read at start never fails. In the implementation a failed
        read disallows unreviewed held-key creates (#8310). Otherwise
        journal-at-start.ts#settleJournalAtStart records nothing and the success keeps the old
        stamp, so a kill before the journal delete leaves an UNSTAMPED stale
        segment that `cdkd rollback` replays: #7529's own "known residual"
        (two independent failures on one run).
     J2 Nested stacks: a child's success never stamps (journal-at-start.ts#settleJournalAtStart).
     J3 A no-change success, which stamps through its refresh save only when a
        journal holds an unnamed segment (deploy-flow/no-change.ts#deployWithoutChanges): every
        modelled deploy changes at least one resource.
     J4 The segment a deploy writes mid-run before its credentials expire, its
        replacement by FailJournal and its drop after the last create: modelled in
        expiry-checkpoint/CdkdExpiryCheckpoint.tla. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Res, MaxDeploys, MaxCrashes, MaxRollbacks,
          WriteAhead,     \* TRUE: every create is covered by a ledger intent (token types)
          DeleteMayFail,  \* TRUE: the success-path journal DeleteObject may fail (no crash)
          StampSuperseded, \* TRUE: a success save names the segments it superseded (#7524 fix)
          LedgerGuard     \* TRUE (#7704 fix): a rollback lets go of each create it took back
                          \* in the ledger, and one that empties a first deploy keeps the record
                          \* (and the ledger) while the ledger names a create AWS
                          \* still holds a resource of

MaxPid == MaxDeploys * Cardinality(Res)
Pids == 1..MaxPid
NoOp == [r |-> "none", kind |-> "none", pid |-> 0, prev |-> 0, n |-> 0]

\* #7710 fix: a destroy settles each create only the ledger names before it
\* deletes the record (and the ledger). An operator, not a constant, so the
\* configs without destroys need no new assignment; P5-prefix replaces it.
DestroyGuard == TRUE
NoDestroyGuard == FALSE
\* #9215 fix: deleteState deletes the journal before the record (P5j-prefix
\* replaces it: the record first, the journal swept after it).
JournalFirst == TRUE
RecordFirst == FALSE
\* #9194 fix: a destroy saves destroyUnsettled before its first delete, and a deploy
\* drops each row that marker leaves naming a resource AWS reports gone (P5r-prefix
\* replaces it: no marker, the row read as unchanged).
Reconcile == TRUE
NoReconcile == FALSE

VARIABLES aws, props, pidRes, st, jr, ledger,
          pc, ep, todo, mem, done, unsaved,
          nextPid, deploysLeft, crashesLeft, rbLeft,
          rbSeg, rbOps, rbPend,
          lastSuccess, staleAct, popped, dupPop,
          sup,      \* state.json's supersededJournalSegments (segment eps)
          atStart,  \* the segments the running deploy read at its start
          rec,      \* state.json exists
          isInit,   \* the running deploy found no state.json (execute.ts initialDeploy)
          rbLetGo,  \* the creates the running rollback took back and has yet to let go
                    \* of in the ledger (#7704)
          dsNamed,  \* the running destroy's snapshot, at its start, of the physical ids
                    \* the record and the journal name (#7710; the code's namedAtStart)
          mark,     \* state.json's destroyUnsettled (#9194): its records may name deleted resources
          dsGone    \* ghost: every pid a destroy or a rollback deleted

vars == <<aws, props, pidRes, st, jr, ledger, pc, ep, todo, mem, done, unsaved,
          nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend,
          lastSuccess, staleAct, popped, dupPop, sup, atStart, rec, isInit, rbLetGo, dsNamed,
          mark, dsGone>>

Init ==
  /\ aws = {} /\ props = [p \in Pids |-> 0] /\ pidRes = [p \in Pids |-> "none"]
  /\ st = [r \in Res |-> 0] /\ jr = <<>> /\ ledger = {}
  /\ pc = "idle" /\ ep = 0 /\ todo = {} /\ mem = [r \in Res |-> 0]
  /\ done = {} /\ unsaved = FALSE
  /\ nextPid = 0 /\ deploysLeft = MaxDeploys /\ crashesLeft = MaxCrashes
  /\ rbLeft = MaxRollbacks /\ rbSeg = 0 /\ rbOps = {} /\ rbPend = NoOp
  /\ lastSuccess = 0 /\ staleAct = FALSE /\ popped = {} /\ dupPop = FALSE
  /\ sup = {} /\ atStart = {}
  /\ rec = FALSE /\ isInit = FALSE /\ rbLetGo = {} /\ dsNamed = {}
  /\ mark = FALSE /\ dsGone = {}

Ghost == <<lastSuccess, staleAct, popped, dupPop>>

\* ---------------- deploy ----------------
\* deploy-flow/destroy-unsettled.ts#reconcileDestroyUnsettled: a marked row AWS reports gone
\* is dropped from the loaded record, so the deploy creates it. A row read present stays
\* suspect (the marker is kept), so the marker is left as it is.
GoneSuspects == IF Reconcile /\ mark /\ rec THEN {r \in Res : st[r] /= 0 /\ st[r] \notin aws} ELSE {}
DeployStart ==
  /\ pc = "idle" /\ deploysLeft > 0
  \* the template declares every r: an unrecorded r is always a CREATE
  /\ \E P \in SUBSET Res : P /= {} /\ {r \in Res : st[r] = 0} \cup GoneSuspects \subseteq P /\ todo' = P
  /\ ep' = ep + 1 /\ deploysLeft' = deploysLeft - 1
  /\ mem' = [r \in Res |-> IF r \in GoneSuspects THEN 0 ELSE st[r]]
  /\ done' = {} /\ unsaved' = FALSE /\ pc' = "run"
  /\ atStart' = {jr[k].ep : k \in 1..Len(jr)}   \* journal-at-start.ts#settleJournalAtStart
  /\ isInit' = ~rec
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, rbLetGo, aws, props, pidRes, st, jr, ledger, nextPid, crashesLeft, rbLeft,
                 rbSeg, rbOps, rbPend, Ghost, sup>>

LedgerPut(r) ==   \* write-ahead intent, state/create-token-ledger.ts
  /\ pc = "run" /\ WriteAhead /\ r \in todo /\ mem[r] = 0 /\ r \notin ledger
  /\ ledger' = ledger \cup {r}
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, pc, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

Untracked(r) == {p \in aws : pidRes[p] = r /\ \A s \in Res : st[s] /= p}

Create(r) ==
  /\ pc = "run" /\ r \in todo /\ mem[r] = 0
  /\ WriteAhead => r \in ledger
  /\ IF WriteAhead /\ Untracked(r) /= {}
     THEN \* the same token hands back the earlier attempt's resource
          LET p == CHOOSE q \in Untracked(r) : TRUE IN
          /\ mem' = [mem EXCEPT ![r] = p]
          /\ done' = done \cup {[r |-> r, kind |-> "C", pid |-> p, prev |-> 0, n |-> Cardinality(done) + 1]}
          /\ props' = [props EXCEPT ![p] = ep]
          /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, pidRes, nextPid>>
     ELSE LET p == nextPid + 1 IN
          /\ nextPid' = p /\ aws' = aws \cup {p}
          /\ props' = [props EXCEPT ![p] = ep] /\ pidRes' = [pidRes EXCEPT ![p] = r]
          /\ mem' = [mem EXCEPT ![r] = p]
          /\ done' = done \cup {[r |-> r, kind |-> "C", pid |-> p, prev |-> 0, n |-> Cardinality(done) + 1]}
  /\ todo' = todo \ {r} /\ unsaved' = TRUE
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, st, jr, ledger, pc, ep, deploysLeft, crashesLeft, rbLeft,
                 rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

Update(r) ==
  /\ pc = "run" /\ r \in todo /\ mem[r] /= 0
  /\ LET p == mem[r] IN
     /\ done' = done \cup {[r |-> r, kind |-> "U", pid |-> p, prev |-> props[p], n |-> Cardinality(done) + 1]}
     /\ props' = [props EXCEPT ![p] = ep]
  /\ todo' = todo \ {r} /\ unsaved' = TRUE
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, pidRes, st, jr, ledger, pc, ep, mem, nextPid, deploysLeft,
                 crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* The per-resource save snapshots the records when it STARTS and lands later
\* (execute.ts#saveChain, not awaited by the ops): it writes the
\* records of the ops completed up to its snapshot (op `n` = k, in completion
\* order: at least one op since the last save landed), so an op completed
\* after the snapshot waits for the next save.  Found by trace validation
\* (CdkdJournalTrace.tla): the model wrote every op's record (st' = mem) in
\* one step.  `n` is an op's completion index in its deploy.
Saved == {d \in done : d.kind = "C" /\ st[d.r] = d.pid}
SaveState ==
  /\ pc = "run" /\ unsaved
  /\ \E k \in {d.n : d \in done} :
       /\ \A d \in Saved : d.n <= k
       /\ \E d \in done : d.n = k /\ d \notin Saved
       \* A row the deploy dropped as gone (GoneSuspects) is absent from every save it writes.
       /\ st' = [r \in Res |-> IF \E d \in done : d.r = r /\ d.kind = "C" /\ d.n <= k THEN mem[r]
                               ELSE IF mem[r] = 0 THEN 0 ELSE st[r]]
       /\ unsaved' = (\E d \in done : d.n > k)
  /\ rec' = TRUE
  /\ UNCHANGED <<mark, dsGone, dsNamed, isInit, rbLetGo, aws, props, pidRes, jr, ledger, pc, ep, todo, mem, done, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

Fail ==           \* execute.ts#executeDeploymentBody
  /\ pc = "run" /\ todo /= {}
  /\ pc' = "failSave"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

FailSave ==       \* execute.ts#executeDeploymentBody
  /\ pc = "failSave"
  /\ st' = mem /\ unsaved' = FALSE /\ pc' = "failJournal" /\ rec' = TRUE
  /\ UNCHANGED <<mark, dsGone, dsNamed, isInit, rbLetGo, aws, props, pidRes, jr, ledger, ep, todo, mem, done, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

FailJournal ==    \* rollback-after-failure.ts#rollbackFailedDeploy -> rollback-journal.ts#appendRollbackJournalSegment
  /\ pc = "failJournal"
  /\ jr' = Append(jr, [ep |-> ep, ops |-> done, initial |-> isInit]) /\ pc' = "idle"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, ledger, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

FinalSave ==      \* deploy-flow.ts#doDeployWithPrefetch, the stamp too
  /\ pc = "run" /\ todo = {}
  /\ st' = mem /\ unsaved' = FALSE /\ pc' = "settle" /\ lastSuccess' = ep
  /\ sup' = IF StampSuperseded THEN atStart ELSE sup
  /\ rec' = TRUE
  /\ UNCHANGED <<mark, dsGone, dsNamed, isInit, rbLetGo, aws, props, pidRes, jr, ledger, ep, todo, mem, done, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend,
                 staleAct, popped, dupPop, atStart>>

Settle ==         \* success-settle.ts#settleSuccessfulDeploy forgets only recorded ids, then settle.ts#settleJournalAfterSuccess
  /\ pc = "settle"
  /\ jr' = <<>> /\ ledger' = {r \in ledger : mem[r] = 0} /\ pc' = "idle"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

SettleDelFail ==  \* settle.ts#deleteRollbackJournalBestEffort: journal survives; supersede ids not read by replay
  /\ pc = "settle" /\ DeleteMayFail
  /\ ledger' = {r \in ledger : mem[r] = 0} /\ pc' = "idle"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* ---------------- cdkd rollback ----------------
\* A segment the record names as superseded keeps none of its completed ops
\* (cli/commands/rollback/superseded-segments.ts#setAsideSuperseded, replay.ts#runRollbackReplay).
LoadOps(seg) == IF StampSuperseded /\ seg.ep \in sup THEN {} ELSE seg.ops

RbStart ==        \* replay.ts#runRollbackReplay
  /\ pc = "idle" /\ rbLeft > 0 /\ jr /= <<>>
  /\ rbLeft' = rbLeft - 1 /\ pc' = "rb"
  /\ rbSeg' = jr[Len(jr)].ep /\ rbOps' = LoadOps(jr[Len(jr)]) /\ rbPend' = NoOp
  /\ UNCHANGED <<mark, dsGone, dsNamed, rbLetGo, rec, isInit, aws, props, pidRes, st, jr, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, Ghost, sup, atStart>>

RbAct(op) ==      \* classify.ts#classifyRollbackOp (CREATE), (in-place UPDATE)
  /\ pc = "rb" /\ rbPend = NoOp /\ rbLetGo = {} /\ op \in rbOps
  /\ IF st[op.r] = op.pid
     THEN /\ IF op.kind = "C" THEN aws' = aws \ {op.pid} ELSE aws' = aws
          /\ dsGone' = IF op.kind = "C" THEN dsGone \cup {op.pid} ELSE dsGone
          \* #9242: the destroyUnsettled save lands before the delete is sent
          \* (replay-delete-marks.ts#markedReplayDelete); the step's save keeps it.
          /\ mark' = (mark \/ (Reconcile /\ op.kind = "C"))
          /\ IF op.kind = "U" THEN props' = [props EXCEPT ![op.pid] = op.prev]
                              ELSE props' = props
          /\ rbPend' = op /\ rbOps' = rbOps
          /\ staleAct' = (staleAct \/ rbSeg < lastSuccess)
     ELSE /\ rbOps' = rbOps \ {op}       \* skip-already-done / skip-mismatch
          /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, rbPend, staleAct>>
  /\ UNCHANGED <<dsNamed, rec, isInit, rbLetGo, pidRes, st, jr, ledger, pc, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, lastSuccess, popped, dupPop, sup, atStart>>

RbSave ==         \* replay.ts#saveState
  /\ pc = "rb" /\ rbPend /= NoOp
  /\ IF rbPend.kind = "C" THEN st' = [st EXCEPT ![rbPend.r] = 0] ELSE st' = st
  /\ rbOps' = rbOps \ {rbPend} /\ rbPend' = NoOp
  \* #7704: a taken-back create's ledger entry goes after this save
  /\ rbLetGo' = IF LedgerGuard /\ rbPend.kind = "C" THEN {rbPend.r} ELSE {}
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, aws, props, pidRes, jr, ledger, pc, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, Ghost, sup, atStart>>

RbPop ==          \* replay.ts#runRollbackReplay -> revision-readers.ts#recreatedCopiesSaver -> rollback-journal.ts#popRollbackJournalSegment
  /\ pc = "rb" /\ rbPend = NoOp /\ rbLetGo = {} /\ rbOps = {}
  /\ LET seg == jr[Len(jr)] IN
     /\ dupPop' = (dupPop \/ seg.ep \in popped)
     /\ popped' = popped \cup {seg.ep}
  /\ jr' = SubSeq(jr, 1, Len(jr) - 1)
  /\ IF Len(jr) = 1
     THEN /\ pc' = "idle" /\ rbSeg' = 0 /\ rbOps' = {}
          \* replay.ts#runRollbackReplay -> ledger-hold.ts#removeFullyRolledBackRecord: the last segment was a first deploy's and no record
          \* is left -> deleteState, which deletes the ledger first
          \* (state-record.ts#deleteState); with LedgerGuard, not while the ledger names a
          \* create whose token a live resource holds (ledger-hold.ts#ledgerHoldsRecord ->
          \* create-token-holders.ts#unsettledCreates). One step: the record and ledger
          \* deletes are the replay's last writes.
          /\ IF /\ jr[1].initial
                /\ \A r \in Res : st[r] = 0
                /\ (LedgerGuard => \A r \in ledger : Untracked(r) = {})
             THEN rec' = FALSE /\ ledger' = {} /\ sup' = {}
             ELSE UNCHANGED <<mark, dsGone, dsNamed, rec, ledger, sup>>
     ELSE /\ pc' = "rb" /\ rbSeg' = jr[Len(jr) - 1].ep /\ rbOps' = LoadOps(jr[Len(jr) - 1])
          /\ UNCHANGED <<mark, dsGone, dsNamed, rec, ledger, sup>>
  /\ UNCHANGED <<mark, dsGone, dsNamed, isInit, rbLetGo, aws, props, pidRes, st, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbPend, lastSuccess, staleAct, atStart>>

RbLetGo ==        \* replay.ts#letGoRolledBackCreates -> create-token-holders.ts#letGoTakenBackCreates -> CreateTokenLedger.letGo
                  \* (providers/create-token-ledger.ts#letGo); a failed let-go is retried
                  \* after the next save in the code, while here the next RbAct waits:
                  \* a left entry only keeps the record, so the model is the stricter
  /\ pc = "rb" /\ rbLetGo /= {}
  /\ ledger' = ledger \ {r \in rbLetGo : Untracked(r) = {}} /\ rbLetGo' = {}
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, aws, props, pidRes, st, jr, pc, ep, todo, mem, done, unsaved, nextPid,
                 deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* ---------------- cdkd destroy (#7710) ----------------
\* Only in NextD. The destroy's lock is held; its journaled orphans and record
\* rows are deleted in any order. A delete and its incremental save are two
\* steps, a kill between them keeping the row (#9215).
InJournal(p) == \E i \in 1..Len(jr) : \E op \in jr[i].ops : op.pid = p
RecOrJournal(p) == (\E r \in Res : st[r] = p) \/ InJournal(p)
\* What a token lookup of a ledger entry finds and settles: a live resource of
\* that logical id whose physical id the destroy's start snapshot does not name
\* (namedAtStart: the record's rows and the journal's ops), whatever logical id
\* the record names.
LedgerOnly(r) == IF r \in ledger
                 THEN {p \in aws : pidRes[p] = r /\ p \notin dsNamed}
                 ELSE {}

DsStart ==
  /\ pc = "idle" /\ rec
  /\ pc' = "ds"
  /\ dsNamed' = {st[r] : r \in Res} \cup {p \in Pids : InJournal(p)}
  /\ UNCHANGED <<mark, dsGone, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* under-lock.ts#destroyStackUnderLock: the marker save before the first delete, when a row
\* is left to delete. One already set (an earlier killed destroy) is saved again unchanged.
Marked == Reconcile /\ (\E r \in Res : st[r] /= 0) => mark
DsMark ==
  /\ pc = "ds" /\ Reconcile /\ ~mark /\ \E r \in Res : st[r] /= 0
  /\ mark' = TRUE
  /\ UNCHANGED <<dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, ledger, pc, ep, todo, mem,
                 done, unsaved, nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup,
                 atStart>>

DsDel(p) ==       \* the provider delete
  /\ pc = "ds" /\ Marked /\ p \in aws /\ RecOrJournal(p)
  /\ aws' = aws \ {p} /\ dsGone' = dsGone \cup {p}
  /\ UNCHANGED <<mark, dsNamed, rec, isInit, rbLetGo, props, pidRes, st, jr, ledger, pc, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* The incremental save: drops rows whose resource AWS no longer holds, some
\* at a time. A row an earlier killed run left naming a gone resource is
\* dropped too (the code's delete of it finds nothing).
GoneRows == {r \in Res : st[r] /= 0 /\ st[r] \notin aws}
DsSave ==
  /\ pc = "ds" /\ Marked
  /\ \E S \in SUBSET GoneRows :
       /\ S /= {}
       /\ st' = [r \in Res |-> IF r \in S THEN 0 ELSE st[r]]
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, jr, ledger, pc, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

DsToken(r) ==     \* ledger-only-creates.ts#settle find by token, delete
  /\ pc = "ds" /\ Marked /\ DestroyGuard /\ LedgerOnly(r) /= {}
  /\ aws' = aws \ LedgerOnly(r)
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, props, pidRes, st, jr, ledger, pc, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* state-record.ts#deleteState: the ledger, then (#9215) the journal, then the
\* record, each one S3 DELETE and a kill allowed between. Each step's guard
\* names the deletes before it (an absent object's delete writes nothing).
DsReady ==
  /\ pc = "ds"
  /\ \A p \in aws : ~RecOrJournal(p)
  \* Its saves flushed first (under-lock.ts#destroyStackUnderLock `await saveChain`). A save
  \* that fails is warned about and skipped there; that arm is left out (deleteState drops
  \* every row anyway, and P5 holds without this guard).
  /\ GoneRows = {}
  /\ DestroyGuard => \A r \in Res : LedgerOnly(r) = {}   \* ledger-only-creates.ts#ledgerOnlyCreatesKeepRecord

DsDeleteLedger ==
  /\ DsReady /\ ledger /= {}
  /\ ledger' = {}
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, pc, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* Before the record; pre-fix (JournalFirst off) the sweep after it.
DsDeleteJournal ==
  /\ DsReady /\ ledger = {} /\ jr /= <<>>
  /\ JournalFirst \/ ~rec
  /\ jr' = <<>>
  /\ pc' = IF rec THEN "ds" ELSE "idle"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

DsDeleteRecord ==
  /\ DsReady /\ ledger = {} /\ rec
  /\ JournalFirst => jr = <<>>
  /\ rec' = FALSE /\ sup' = {} /\ st' = [r \in Res |-> 0] /\ mark' = FALSE
  /\ pc' = IF jr = <<>> THEN "idle" ELSE "ds"
  /\ UNCHANGED <<dsGone, dsNamed, isInit, rbLetGo, aws, props, pidRes, jr, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, atStart>>

DsKeep ==         \* a failure, a skip or an unsettled create keeps the record
  /\ pc = "ds" /\ pc' = "idle"
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, rbLetGo, aws, props, pidRes, st, jr, ledger, ep, todo, mem, done, unsaved,
                 nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend, Ghost, sup, atStart>>

\* ---------------- kill -9 ----------------
Crash ==
  /\ pc /= "idle" /\ crashesLeft > 0
  /\ crashesLeft' = crashesLeft - 1 /\ pc' = "idle"
  /\ todo' = {} /\ done' = {} /\ unsaved' = FALSE /\ rbOps' = {} /\ rbPend' = NoOp
  /\ rbSeg' = 0 /\ rbLetGo' = {}
  /\ UNCHANGED <<mark, dsGone, dsNamed, rec, isInit, aws, props, pidRes, st, jr, ledger, ep, mem, nextPid, deploysLeft,
                 rbLeft, Ghost, sup, atStart>>

Next ==
  \/ DeployStart \/ SaveState \/ Fail \/ FailSave \/ FailJournal \/ FinalSave
  \/ Settle \/ SettleDelFail \/ RbStart \/ RbSave \/ RbLetGo \/ RbPop \/ Crash
  \/ \E r \in Res : LedgerPut(r) \/ Create(r) \/ Update(r)
  \/ \E i \in 1..Len(jr) : \E op \in jr[i].ops : RbAct(op)

Spec == Init /\ [][Next]_vars

\* #7710: Next with `cdkd destroy` (configs P5, P5-prefix).
NextD ==
  \/ Next \/ DsStart \/ DsMark \/ DsSave \/ DsDeleteLedger \/ DsDeleteJournal \/ DsDeleteRecord \/ DsKeep
  \/ \E p \in Pids : DsDel(p)
  \/ \E r \in Res : DsToken(r)

\* ---------------- properties ----------------
TypeOK == pc \in {"idle", "run", "failSave", "failJournal", "settle", "rb", "ds"}

\* P1: every live resource cdkd created is named by state, the journal or the ledger.
NoUntrackedOrphan ==
  \A p \in aws : (\E r \in Res : st[r] = p) \/ InJournal(p) \/ pidRes[p] \in ledger
\* P2: no replay acts on a segment older than a deploy whose success save landed.
NoStaleReplay == ~staleAct
\* P3: a segment is popped at most once.
PopOnce == ~dupPop
\* P4: when nothing runs, no journal segment predates the last successful deploy.
\* With #7524's fix a stale segment may survive (a kill before the delete) but
\* is inert: the success that superseded it names it in state.json.
\* P6 (#9194, #9242): a deploy's success save names no resource a destroy or a rollback deleted.
DeployConverges == pc = "settle" => \A r \in Res : st[r] \notin dsGone

NoStaleJournal == pc = "idle" => \A i \in 1..Len(jr) :
                    jr[i].ep > lastSuccess \/ (StampSuperseded /\ jr[i].ep \in sup)
=============================================================================
