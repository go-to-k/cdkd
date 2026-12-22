------------------------------ MODULE CdkdDag ------------------------------
(***************************************************************************)
(* Model of cdkd's CREATE/UPDATE DAG phase (executeDeployment), the        *)
(* per-resource save chain, SIGINT and force-quit (second SIGINT).         *)
(* Repo read at 847c5f607 (dag-executor.ts at #7540). Paths rel. to src/.*)
(*                                                                         *)
(* Cited files (each short citation below resolves to one of these; the    *)
(* tla-sync gate in .markgate.yml covers every one):                       *)
(*   src/deployment/dag-executor.ts                                        *)
(*   src/deployment/deploy-engine/create.ts                                *)
(*   src/deployment/deploy-engine/deploy-flow.ts                           *)
(*   src/deployment/deploy-engine/execute.ts                               *)
(*   src/deployment/deploy-engine/execute/provision-node.ts                *)
(*   src/deployment/deploy-engine/execute/force-quit-flush.ts              *)
(*   src/deployment/deploy-engine/execute/rollback-after-failure.ts        *)
(*   src/deployment/deploy-engine/rollback/journal-write.ts                *)
(*   src/deployment/force-quit-journal.ts                                  *)
(*   src/cli/commands/deploy/helpers.ts                                    *)
(*   src/provisioning/created-resource-sink.ts                             *)
(*   docs/provider-rules.md                                                *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 JS is single-threaded; a step = code between two awaits that can    *)
(*     yield to a MACROTASK (I/O, signal). Microtask chains with no I/O    *)
(*     between them are fused into one step.                               *)
(*  A2 Only CREATE ops are modelled (a node = one resource); a create      *)
(*     either makes the resource or not, nondeterministically.             *)
(*  A3 Provider contract (docs/provider-rules.md): a create that           *)
(*     made the resource and then fails MARKS the error with its id, and   *)
(*     (constant Reports) reports it to the CreatedResourceSink the moment *)
(*     the create call returns (provisioning/created-resource-sink.ts).    *)
(*  A4 S3 state writes are whole-object overwrites, may fail (warn only,   *)
(*     execute.ts#saveStateAfterResource). The pre-rollback save is assumed to succeed *)
(*     (the journal written beside it names every op anyway). With         *)
(*     SuccessTail, the success path's end is modelled step by step: the   *)
(*     re-save of records a failed save left behind (GuardStateBehind),    *)
(*     the flush's takeOver, and a final save (deploy-flow.ts) that may    *)
(*     fail, with a force-quit able to land between any two of them.       *)
(*     Without it, the success path ends in one step whose final save     *)
(*     succeeds (EngineFinish).                                            *)
(*  A5 The approval hold (#7312) and lost-child enqueue are not modelled.  *)
(*  A6 The force-quit exit budget (5 s) firing before the journal write    *)
(*     is a documented limitation (deploy/helpers.ts#finish); gated by     *)
(*     constant BudgetExit.                                                *)
(*  A8 FlushRechecks: the flush's last re-check that finds nothing new and *)
(*     the process exit are one step (A1): the flusher returns, and        *)
(*     startForceQuitFlushes' `done` and exitAfterAbortingUploads' `finish`*)
(*     chain on promises with no I/O between them. Exceptions: an upload   *)
(*     abort still in flight (deploy/helpers.ts#exitAfterAbortingUploads), and another *)
(*     stack's flush still writing (`done` waits for every flusher,        *)
(*     force-quit-journal.ts#startForceQuitFlushes). The re-check's 3-round cap and its *)
(*     stop on a failed write are not modelled (3 nodes: at most 3 adds).  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Nodes,        \* resources in the DAG
  Deps,         \* [Nodes -> SUBSET Nodes]
  C,            \* --concurrency
  Reports,      \* provider reports its create to the sink (A3)
  Window,       \* awaits exist between "record in newResources + clear sink"
                \* (create.ts#provisionCreate) and completedOperations.push (provision-node.ts#provisionCreateUpdateNode)
  PostFail,     \* a node can fail AFTER completedOperations.push without
                \* setting engine.interrupted (provision-node.ts#provisionCreateUpdateNode)
  BudgetExit,   \* A6
  FlushReadsRecords, \* TRUE on main (#7525's fix, #7530): the force-quit flush
                     \* also records a running node's live newResources entry
  HaltOnFailure,     \* TRUE on main (#7540's fix): the executor stops new
                     \* dispatch at the first rejection it records
                     \* (dag-executor.ts#halted), not only on cancelled()
  FlushRechecks, \* TRUE on main (#7528's fix): once its segment is written,
                 \* the flush checks again and adds what settled meanwhile
  SuccessTail,   \* model the success path's end step by step (A4)
  GuardStateBehind \* TRUE on main (#7700's fix): before the flush's takeOver,
                   \* records a failed save left out of state.json are saved
                   \* again, and journaled when that save fails too

VARIABLES
  st,        \* DagNode.state  (dag-executor.ts#DagNodeState)
  ph,        \* per running node: "idle" | "called" | "recorded"
  aws,       \* resource exists in AWS
  sink,      \* CreatedResourceSink holds its id
  mem,       \* newResources[logicalId] set (in-memory record)
  compl,     \* in completedOperations (carries physicalId)
  failedId,  \* in failedOperations WITH a physical id
  interrupted, \* engine.interrupted (DagExecutor cancelled())
  sigs,      \* SIGINTs received (bounded 0..2)
  fq,        \* force-quit flusher: "none" | "wait" | "snap" | "written" | "done"
  reg,       \* flusher registered (force-quit-journal.ts#registerForceQuitFlush)
  journal,   \* ids journaled WITH a physical id
  persisted, \* ids in state.json on S3
  queued,    \* queuedSave !== undefined (execute.ts#executeDeploymentBody)
  saving,    \* a savePartialState in flight on the chain
  snap,      \* the records the in-flight save carries
  regress,   \* a save wrote fewer records than the last one (history)
  dispAfterFail, \* a node was dispatched after some node failed (history)
  run,       \* "exec" | "drained" | "resave" | "final" | "done"
  exited,
  snapKnown, \* resources whose create had RETURNED in-process when the
             \* force-quit flusher took its snapshot (a call still in flight
             \* then can complete in AWS after any snapshot: inherently
             \* unrecordable, so not counted -- assumption A7)
  exitKind,  \* "none" | "engine" | "fq"
  saveFailed \* the last settled save failed (execute.ts `stateBehind`, #7700)

vars == <<st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq, reg,
          journal, persisted, queued, saving, snap, regress, dispAfterFail,
          run, exited, snapKnown, exitKind, saveFailed>>

Running == {n \in Nodes : st[n] = "running"}
AnyFailed == \E n \in Nodes : st[n] = "failed"
Live == ~exited

Init ==
  /\ st = [n \in Nodes |-> "pending"]
  /\ ph = [n \in Nodes |-> "idle"]
  /\ aws = [n \in Nodes |-> FALSE]
  /\ sink = [n \in Nodes |-> FALSE]
  /\ mem = [n \in Nodes |-> FALSE]
  /\ compl = [n \in Nodes |-> FALSE]
  /\ failedId = [n \in Nodes |-> FALSE]
  /\ interrupted = FALSE /\ sigs = 0 /\ fq = "none" /\ reg = TRUE
  /\ journal = {} /\ persisted = {}
  /\ queued = FALSE /\ saving = FALSE /\ snap = {}
  /\ regress = FALSE /\ dispAfterFail = FALSE
  /\ run = "exec" /\ exited = FALSE
  /\ snapKnown = {} /\ exitKind = "none" /\ saveFailed = FALSE

-----------------------------------------------------------------------------
(* DAG executor *)

\* dag-executor.ts#dispatch (deps completed, !halted, active<C).
\* halted() = cancelled() (interrupted) or, with HaltOnFailure, a recorded
\* rejection (#halted). A failed node never leaves "failed", so AnyFailed is
\* "some rejection was recorded". The deploy phase modelled here passes no
\* continueAfterFailure (destroy and the cleanup pass do; not modelled).
CanDispatch(n) ==
  /\ st[n] = "pending"
  /\ \A d \in Deps[n] : st[d] = "completed"
  /\ Cardinality(Running) < C
  /\ ~interrupted
  /\ ~(HaltOnFailure /\ AnyFailed)

Dispatch(n) ==
  /\ Live /\ run = "exec" /\ CanDispatch(n)
  /\ st' = [st EXCEPT ![n] = "running"]
  /\ ph' = [ph EXCEPT ![n] = "idle"]
  /\ dispAfterFail' = (dispAfterFail \/ AnyFailed)
  /\ UNCHANGED <<saveFailed, aws, sink, mem, compl, failedId, interrupted, sigs, fq, reg,
                 journal, persisted, queued, saving, snap, regress, run, exited, snapKnown, exitKind>>

\* dag-executor.ts#dispatch
CanSkip(n) == st[n] = "pending" /\ \E d \in Deps[n] : st[d] \in {"failed", "skipped"}
Skip(n) ==
  /\ Live /\ run = "exec" /\ CanSkip(n)
  /\ st' = [st EXCEPT ![n] = "skipped"]
  /\ UNCHANGED <<saveFailed, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq, reg,
                 journal, persisted, queued, saving, snap, regress, dispAfterFail,
                 run, exited, snapKnown, exitKind>>

-----------------------------------------------------------------------------
(* One node's provisioning (deploy-engine/execute/provision-node.ts) *)

\* Provider create call returns; report to sink before any wait (A3).
CallOK(n) ==
  /\ Live /\ st[n] = "running" /\ ph[n] = "idle"
  /\ ph' = [ph EXCEPT ![n] = "called"]
  /\ aws' = [aws EXCEPT ![n] = TRUE]
  /\ sink' = [sink EXCEPT ![n] = Reports]
  /\ UNCHANGED <<saveFailed, st, mem, compl, failedId, interrupted, sigs, fq, reg, journal,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

\* Create fails (made or did not make the resource), or a post-create wait
\* inside provisionResource fails. Catch sets interrupted synchronously
\* (provision-node.ts#provisionCreateUpdateNode) and journals failedOp with the marked id
\* (provision-node.ts#provisionCreateUpdateNode) -- A3.
Fail(n) ==
  /\ Live /\ st[n] = "running"
  \* from "recorded": newResources holds the id, so failedOp.physicalId is
  \* set (provision-node.ts#provisionCreateUpdateNode).
  /\ \E made \in (IF ph[n] \in {"called", "recorded"} THEN {TRUE} ELSE BOOLEAN) :
       /\ aws' = [aws EXCEPT ![n] = made]
       /\ failedId' = [failedId EXCEPT ![n] = made]
  /\ st' = [st EXCEPT ![n] = "failed"]
  /\ sink' = [sink EXCEPT ![n] = FALSE]   \* inFlightCreatedSinks.delete (provision-node.ts#provisionCreateUpdateNode)
  /\ interrupted' = TRUE
  /\ UNCHANGED <<saveFailed, ph, mem, compl, sigs, fq, reg, journal, persisted, queued, saving,
                 snap, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

\* saveStateAfterResource (execute.ts#saveStateAfterResource): join a queued save or queue one.
Enqueue == queued' = TRUE

\* create.ts#provisionCreate newResources[id] = ...; create.ts#clearCreatedReport().
Record(n) ==
  /\ Live /\ Window /\ st[n] = "running" /\ ph[n] = "called"
  /\ ph' = [ph EXCEPT ![n] = "recorded"]
  /\ mem' = [mem EXCEPT ![n] = TRUE]
  /\ sink' = [sink EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<saveFailed, st, aws, compl, failedId, interrupted, sigs, fq, reg, journal,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

\* provision-node.ts#completedOperations, #saveStateAfterResource,
\* dag-executor.ts#dispatch state = 'completed'. Without Window, fused with Record.
Complete(n) ==
  /\ Live /\ st[n] = "running"
  /\ IF Window THEN ph[n] = "recorded" ELSE ph[n] = "called"
  /\ mem' = [mem EXCEPT ![n] = TRUE]
  /\ sink' = [sink EXCEPT ![n] = FALSE]
  /\ compl' = [compl EXCEPT ![n] = TRUE]
  /\ st' = [st EXCEPT ![n] = "completed"]
  /\ Enqueue
  /\ UNCHANGED <<saveFailed, ph, aws, failedId, interrupted, sigs, fq, reg, journal, persisted,
                 saving, snap, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

\* PostFail: the node already pushed completedOperations and queued its save,
\* then a later await throws (provision-node.ts#provisionCreateUpdateNode) -- DAG marks it
\* failed (dag-executor.ts#dispatch). Modelled as a completed node flipping.
PostRecordFail(n) ==
  /\ Live /\ PostFail /\ st[n] = "completed" /\ compl[n]
  /\ ~(\E m \in Nodes : n \in Deps[m] /\ st[m] # "pending")  \* before dependents could start
  /\ st' = [st EXCEPT ![n] = "failed"]
  /\ UNCHANGED <<saveFailed, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq, reg,
                 journal, persisted, queued, saving, snap, regress, dispAfterFail,
                 run, exited, snapKnown, exitKind>>

-----------------------------------------------------------------------------
(* Save chain (execute.ts#executeDeploymentBody)                           *)

\* Chain starts the queued save: queuedSave = undefined, then build the
\* state from LIVE newResources (execute.ts#saveStateAfterResource, #savePartialState).
SaveStart ==
  /\ Live /\ queued /\ ~saving
  /\ queued' = FALSE /\ saving' = TRUE
  /\ snap' = {n \in Nodes : mem[n]}
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 reg, journal, persisted, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

SaveEnd ==
  /\ Live /\ saving
  /\ \/ /\ persisted' = snap
        /\ regress' = (regress \/ ~(persisted \subseteq snap))
        /\ saveFailed' = FALSE
     \/ /\ UNCHANGED <<persisted, regress>>   \* save failed: warn only (A4)
        /\ saveFailed' = TRUE
  /\ saving' = FALSE
  /\ UNCHANGED <<st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 reg, journal, queued, snap, dispAfterFail, run, exited, snapKnown, exitKind>>

-----------------------------------------------------------------------------
(* Drain and the engine's own exit path *)

\* dag-executor.ts#dispatch: active === 0 and nothing more to dispatch/skip.
Drain ==
  /\ Live /\ run = "exec" /\ Running = {}
  /\ \A n \in Nodes : ~CanDispatch(n) /\ ~CanSkip(n)
  /\ run' = "drained"
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 reg, journal, persisted, queued, saving, snap, regress,
                 dispAfterFail, exited, snapKnown, exitKind>>

Succeeded == ~interrupted /\ ~AnyFailed

\* execute.ts#executeDeploymentBody await saveChain; then on failure/interrupt the
\* pre-rollback save of newResources (execute.ts#executeDeploymentBody), takeOver
\* (execute.ts#executeDeploymentBody) and the journal write (rollback-after-failure.ts#rollbackFailedDeploy),
\* synchronous up to trackJournalWrite (journal-write.ts#writeRollbackJournalSegment). On success the
\* final save records everything. Waits for a started flush (takeOver).
EngineFinish ==
  /\ Live /\ run = "drained" /\ ~queued /\ ~saving
  /\ fq \in {"none", "done"}
  /\ ~(SuccessTail /\ Succeeded /\ fq = "none")
  /\ persisted' = {n \in Nodes : mem[n]}
  /\ journal' = IF fq = "none"
                  THEN journal \cup {n \in Nodes : compl[n] \/ failedId[n]}
                  ELSE journal
  /\ reg' = FALSE
  /\ run' = "done"
  /\ exited' = TRUE
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 queued, saving, snap, regress, dispAfterFail, snapKnown>>
  /\ exitKind' = "engine"


\* SuccessTail: the success path past the DAG (execute.ts#executeDeploymentBody, the outputs resolved).
\* GuardStateBehind (#7700's fix): with a record the last save left out, one
\* more save of the live records runs while the flush is still registered;
\* without it (main before #7700), takeOver unregisters the flush at once.
TailCheck ==
  /\ Live /\ SuccessTail /\ run = "drained" /\ ~queued /\ ~saving
  /\ fq = "none" /\ Succeeded
  /\ IF GuardStateBehind /\ saveFailed
       THEN /\ run' = "resave" /\ saving' = TRUE
            /\ snap' = {n \in Nodes : mem[n]}
            /\ UNCHANGED reg
       ELSE /\ run' = "final" /\ reg' = FALSE /\ UNCHANGED <<saveFailed, saving, snap>>
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 journal, persisted, queued, regress, dispAfterFail, exited,
                 snapKnown, exitKind>>

\* The re-save settled (SaveEnd, either way). Landed: takeOver. Failed: takeOver,
\* a journal segment of every op (as the output-failure path writes one), and
\* the deploy throws. A force-quit meanwhile journals instead (the flush).
ResaveDone ==
  /\ Live /\ run = "resave" /\ ~saving /\ fq = "none"
  /\ reg' = FALSE
  /\ IF saveFailed
       THEN /\ journal' = journal \cup {n \in Nodes : compl[n] \/ failedId[n]}
            /\ run' = "done" /\ exited' = TRUE /\ exitKind' = "engine"
       ELSE /\ run' = "final" /\ UNCHANGED <<saveFailed, journal, exited, exitKind>>
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 persisted, queued, saving, snap, regress, dispAfterFail, snapKnown>>

\* deploy-flow.ts: the final save, which may fail (the deploy then throws with
\* no journal written). A force-quit before it lands exits (Sigint2, no flush).
FinalSave ==
  /\ Live /\ run = "final"
  /\ \/ persisted' = {n \in Nodes : mem[n]}
     \/ UNCHANGED persisted
  /\ run' = "done" /\ exited' = TRUE /\ exitKind' = "engine"
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 reg, journal, queued, saving, snap, regress, dispAfterFail, snapKnown>>

-----------------------------------------------------------------------------
(* Signals *)

\* deploy-engine/deploy-flow.ts#sigintHandler
Sigint1 ==
  /\ Live /\ sigs = 0
  /\ sigs' = 1 /\ interrupted' = TRUE
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, fq, reg, journal,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, exited, snapKnown, exitKind>>

\* cli/commands/deploy/helpers.ts#forceQuit -> startForceQuitFlushes
\* (force-quit-journal.ts#startForceQuitFlushes); flusher sets interrupted
\* (force-quit-flush.ts#forceQuitFlusher). With no flusher registered, only in-flight
\* journal writes are awaited, which EngineFinish made atomic -> exit.
Sigint2 ==
  /\ Live /\ sigs = 1
  /\ sigs' = 2 /\ interrupted' = TRUE
  /\ IF reg THEN fq' = "wait" /\ UNCHANGED exited
            ELSE exited' = TRUE /\ UNCHANGED fq
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, reg, journal,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, snapKnown>>
  /\ exitKind' = IF reg THEN exitKind ELSE "engine"

\* force-quit-flush.ts#forceQuitFlusher: wait for the save chain OR 1 s.
FlushWaitDone ==
  /\ Live /\ fq = "wait"
  /\ \/ ~queued /\ ~saving
     \/ TRUE                                   \* FORCE_QUIT_STATE_WAIT_MS fired
  /\ fq' = "snap"
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, reg,
                 journal, persisted, queued, saving, snap, regress, dispAfterFail,
                 run, exited, snapKnown, exitKind>>

\* What the flush journals with an id (journaledFailedOperations,
\* force-quit-flush.ts#journaledFailedOperations): the engine's failed ops (a deadline-failed
\* create's pending report settled on a copy), and the in-flight ops
\* (#inFlightOperationsAsFailed, a CREATE with no physical id)
\* completed by #settleInFlightCreates (the sink, and --
\* FlushReadsRecords, #7525's fix -- a node whose live record names the
\* resource, #unrecordedPhysicalId). A node that completes after the
\* snapshot carries its id in compl (the re-check reads its record).
FlushSet ==
  {n \in Nodes : compl[n] \/ failedId[n]
                \/ (st[n] = "running" /\ sink[n])
                \/ (FlushReadsRecords /\ st[n] = "running" /\ mem[n])}

\* force-quit-flush.ts#forceQuitFlusher: the flush waits for one more save of the
\* live records (#forceQuitFlusher), then writes FlushSet + completed ops as one
\* segment. A node can settle while that write is in flight.
FlushWrite ==
  /\ Live /\ fq = "snap"
  /\ journal' = journal \cup FlushSet
  /\ fq' = IF FlushRechecks THEN "written" ELSE "done"
  /\ snapKnown' = {n \in Nodes : aws[n]}
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, reg,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, exited, exitKind>>

\* #7528's fix, journalLateOutcomes (force-quit-flush.ts#journalLateOutcomes): build
\* FlushSet again; with something new, replace the segment's failed ops in
\* place (one more write, during which more can settle); with nothing new,
\* the flush returns and the process exits in the same step (A8).
FlushRecheck ==
  /\ Live /\ fq = "written"
  /\ IF FlushSet \subseteq journal
       THEN /\ fq' = "done" /\ exited' = TRUE /\ exitKind' = "fq"
            /\ UNCHANGED journal
       ELSE /\ journal' = journal \cup FlushSet
            /\ UNCHANGED <<saveFailed, fq, exited, exitKind>>
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, reg,
                 persisted, queued, saving, snap, regress, dispAfterFail, run, snapKnown>>

\* deploy/helpers.ts#exitAfterAbortingUploads exit after flush; #finish budget exit (A6).
FQExit ==
  /\ Live
  /\ \/ fq = "done"
     \/ BudgetExit /\ fq \in {"wait", "snap", "written"}
  /\ exited' = TRUE
  /\ UNCHANGED <<saveFailed, st, ph, aws, sink, mem, compl, failedId, interrupted, sigs, fq,
                 reg, journal, persisted, queued, saving, snap, regress,
                 dispAfterFail, run, snapKnown>>
  /\ exitKind' = "fq"

Done == exited /\ UNCHANGED vars

Next ==
  \/ \E n \in Nodes : Dispatch(n) \/ Skip(n) \/ CallOK(n) \/ Fail(n)
                      \/ Record(n) \/ Complete(n) \/ PostRecordFail(n)
  \/ SaveStart \/ SaveEnd \/ Drain \/ EngineFinish
  \/ TailCheck \/ ResaveDone \/ FinalSave
  \/ Sigint1 \/ Sigint2 \/ FlushWaitDone \/ FlushWrite \/ FlushRecheck \/ FQExit
  \/ Done

\* Fairness for the system (not the environment: no fairness on signals/Fail).
Fair ==
  /\ \A n \in Nodes : WF_vars(Dispatch(n)) /\ WF_vars(Skip(n))
                      /\ WF_vars(Record(n)) /\ WF_vars(Complete(n))
                      /\ WF_vars(CallOK(n) \/ Fail(n))
  /\ WF_vars(SaveStart) /\ WF_vars(SaveEnd) /\ WF_vars(Drain)
  /\ WF_vars(EngineFinish) /\ WF_vars(FlushWaitDone) /\ WF_vars(FlushWrite)
  /\ WF_vars(TailCheck) /\ WF_vars(ResaveDone) /\ WF_vars(FinalSave)
  /\ WF_vars(FlushRecheck) /\ WF_vars(FQExit)

Spec == Init /\ [][Next]_vars /\ Fair

-----------------------------------------------------------------------------
(* Properties *)

TypeOK ==
  /\ st \in [Nodes -> {"pending", "running", "completed", "failed", "skipped"}]
  /\ fq \in {"none", "wait", "snap", "written", "done"}
  /\ sigs \in 0..2

\* P1 dag-executor.ts#dispatch dispatches a node once ALL of its
\* dependencies are completed.
DepsBeforeStart ==
  \A n \in Nodes : st[n] \in {"running", "completed"} =>
     \A d \in Deps[n] : st[d] = "completed"

\* P2 dag-executor.ts#dispatch / architecture.md "Bounded by --concurrency".
ConcurrencyBound == Cardinality(Running) <= C

\* P3a dag-executor.ts#halted no new dispatch after the first failure.
NoDispatchAfterFailure == ~dispAfterFail

\* P3b force-quit-journal.ts#registerForceQuitFlush / execute.ts#executeDeploymentBody: at exit, every
\* resource made in AWS is in state.json or in the journal with its id.
\* Weak form: once a force-quit flush started, only what had returned
\* in-process at its snapshot must be recorded (A7).
NoLostResource ==
  exited =>
    LET mustHold == IF fq # "none" THEN snapKnown ELSE {n \in Nodes : aws[n]}
    IN  mustHold \subseteq (persisted \cup journal)

\* Strong form: everything whose create RETURNED in-process before exit
\* (aws[n] /\ ph[n] # "idle", or a marked failure) is recorded.
Learned == {n \in Nodes : aws[n] /\ (ph[n] # "idle" \/ compl[n] \/ failedId[n])}
NoLostLearnedResource ==
  exited => (Learned \cup snapKnown) \subseteq (persisted \cup journal)

\* P5 execute.ts#executeDeploymentBody serialized saves never persist an older record set.
SaveMonotone == ~regress

\* P4 every run terminates.
Termination == <>exited
=============================================================================
