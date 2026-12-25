--------------------------- MODULE CdkdJournalTrace ---------------------------
(* Trace validation of CdkdJournal against the real TypeScript code.

   tests/unit/state/journal-trace.test.ts drives real DeployEngine.deploy
   (--no-rollback), `cdkd rollback` and `cdkd destroy` processes over the real
   S3StateBackend on an in-memory S3, with kill -9 at random steps (the
   journal crash-consistency harness, tests/unit/state/_journal-harness.ts),
   and records each effect at the S3 / provider boundary in this model's
   vocabulary (`JournalEvent`): a command's start, a write of state.json,
   of the journal or of the ledger (with what the object holds after it), a
   provider create / update / delete, a refused journal delete, a kill, a
   command's end.  It writes them as the module TraceData (`Traces`).  This
   spec accepts a trace iff it is a behavior of CdkdJournal: each event is
   consumed by the CdkdJournal action it is, with the model's state after it
   equal to what the event observed.  An event no action explains leaves no
   successor: TLC reports a DEADLOCK (deadlock checking stays on).

   Id mapping: resource logical ids "A", "B" are the model's Res; the
   harness's physical id fs-N is the model's pid N (both count new creates
   only: a create the ledger's token hands back mints none).

   Steps that consume no event, each where the model abstracts a step the
   code takes without an observable effect:
     - SilentFail: CdkdJournal's Fail (a provider op fails) writes nothing;
       taken only right before the deploy's failure save: its last state.json
       write before the journal write that records the failure, or a save no
       per-resource save explains (a failure save a kill then cut short).
     - SilentSkip: an RbAct that skips (skip-already-done / skip-mismatch)
       sends nothing.
     - A write that leaves the model's abstraction of that object as it is (a
       re-save of the same records, a ledger rewrite naming the same ids, a
       journal write keeping its segment count) is a stuttering step: the
       model does not distinguish it.  Every OTHER write must be an action.
     - A command that changes nothing the model has: a rollback with nothing
       to roll back, a destroy with no record, a kill before a command's
       first modelled step, a destroy's refused delete, a destroy's delete of
       a recorded resource AWS no longer holds. *)
EXTENDS Naturals, Sequences, FiniteSets, TraceData

CONSTANTS Res, MaxDeploys, MaxCrashes, MaxRollbacks,
          WriteAhead, DeleteMayFail, StampSuperseded, LedgerGuard

VARIABLES aws, props, pidRes, st, jr, ledger,
          pc, ep, todo, mem, done, unsaved,
          nextPid, deploysLeft, crashesLeft, rbLeft,
          rbSeg, rbOps, rbPend,
          lastSuccess, staleAct, popped, dupPop,
          sup, atStart, rec, isInit, rbLetGo, dsNamed, mark, dsGone,
          tr,   \* which trace
          i     \* the next unconsumed event

J == INSTANCE CdkdJournal
jvars == <<aws, props, pidRes, st, jr, ledger, pc, ep, todo, mem, done, unsaved,
           nextPid, deploysLeft, crashesLeft, rbLeft, rbSeg, rbOps, rbPend,
           lastSuccess, staleAct, popped, dupPop, sup, atStart, rec, isInit, rbLetGo, dsNamed,
           mark, dsGone>>

Log == Traces[tr]
E == Log[i]
More == i <= Len(Log)

Init == J!Init /\ tr \in DOMAIN Traces /\ i = 1

\* What the code's objects hold after an action, as the model has them.
StateIs(e) == rec' = e.rec /\ (e.rec => st' = e.st)
LedgerIs(e) == ledger' = e.ledger
\* The journal: its segments, each by its completed ops (logical id, C / U, pid).
OpsOf(seg) == {[r |-> d.r, kind |-> d.kind, pid |-> d.pid] : d \in seg.ops}
SegsAre(j, e) == Len(j) = e.n /\ \A k \in 1..e.n : OpsOf(j[k]) = e.segs[k]
JournalIs(e) == SegsAre(jr', e)

\* A write that leaves the model's abstraction of its object unchanged.
Same(e) ==
  CASE e.k = "state"  -> rec = e.rec /\ (e.rec => st = e.st)
    [] e.k = "ledger" -> ledger = e.ledger
    [] e.k = "journal" -> SegsAre(jr, e)
    [] OTHER -> FALSE

\* The deploy's failure save: its last state.json write before the journal
\* write that records the failure (FailJournal), within the same command.
CmdEnd(k) == Log[k].k \in {"start", "kill", "end"}
\* The settle's journal delete is refused later in this command (it forgets the ledger first).
\* The settle's journal delete lands later in this command (or there is no journal).
JournalGoesLater(k) ==
  \/ jr = <<>>
  \/ \E j \in (k + 1)..Len(Log) :
       /\ Log[j].k = "journal" /\ Log[j].cmd = "deploy" /\ Log[j].n = 0
       /\ \A m \in (k + 1)..(j - 1) : ~CmdEnd(m)
IsFailSave(k) ==
  \E j \in (k + 1)..Len(Log) :
    /\ Log[j].k = "journal" /\ Log[j].cmd = "deploy" /\ Log[j].n > Len(jr)
    /\ \A m \in (k + 1)..(j - 1) : ~CmdEnd(m) /\ ~(Log[m].k = "state" /\ Log[m].cmd = "deploy")

Act(e) ==
  CASE e.k = "start" /\ e.cmd = "deploy"   -> J!DeployStart /\ todo' = e.todo
    [] e.k = "start" /\ e.cmd = "rollback" -> J!RbStart
    [] e.k = "start" /\ e.cmd = "destroy"  -> J!DsStart
    [] e.k = "ledger" ->
         \/ \E r \in Res : J!LedgerPut(r) /\ LedgerIs(e)
         \/ J!RbLetGo /\ LedgerIs(e)
         \* The success settle's forget (success-settle.ts), when it comes first.
         \* When the journal is not deleted after the forget within this command
         \* (a refused delete, or a kill first), the settle leaves it: SettleDelFail.
         \/ e.cmd = "deploy" /\ JournalGoesLater(i) /\ J!Settle /\ LedgerIs(e)
         \/ e.cmd = "deploy" /\ ~JournalGoesLater(i) /\ J!SettleDelFail /\ LedgerIs(e)
         \* The destroy's record delete starts with the ledger's (state-record.ts deleteState).
         \/ e.cmd = "destroy" /\ J!DsDeleteLedger /\ LedgerIs(e)
    [] e.k = "aws" /\ e.op = "create" ->
         \E r \in Res : r = e.r /\ J!Create(r) /\ mem'[r] = e.pid
    [] e.k = "aws" /\ e.op = "update" /\ e.cmd = "deploy" ->
         \E r \in Res : r = e.r /\ J!Update(r) /\ mem[r] = e.pid
    [] e.k = "aws" /\ e.cmd = "rollback" ->
         \E k \in 1..Len(jr) : \E op \in jr[k].ops :
           /\ op.r = e.r /\ op.pid = e.pid
           /\ op.kind = (IF e.op = "delete" THEN "C" ELSE "U")
           /\ J!RbAct(op) /\ rbPend' = op
    [] e.k = "aws" /\ e.op = "delete" /\ e.cmd = "destroy" ->
         \/ J!DsDel(e.pid)
         \/ \E r \in Res : r = e.r /\ J!DsToken(r) /\ e.pid \notin aws'
    [] e.k = "state" /\ e.cmd = "deploy" /\ e.final -> J!FinalSave /\ StateIs(e)
    \* FailSave once SilentFail put the run in "failSave"; SaveState otherwise (exclusive by pc).
    [] e.k = "state" /\ e.cmd = "deploy" -> (J!FailSave \/ J!SaveState) /\ StateIs(e)
    [] e.k = "state" /\ e.cmd = "rollback" ->
         \/ J!RbSave /\ StateIs(e)
         \/ J!RbPop /\ StateIs(e)
    \* An incremental save dropping deleted rows, or the record's delete.
    \* The first is the destroyUnsettled save before any delete (#9194): the rows as loaded.
    [] e.k = "state" /\ e.cmd = "destroy" -> (J!DsMark \/ J!DsSave \/ J!DsDeleteRecord) /\ StateIs(e)
    [] e.k = "journal" /\ e.cmd = "deploy" ->
         (J!FailJournal \/ J!Settle) /\ JournalIs(e)
    [] e.k = "journal" /\ e.cmd = "rollback" -> J!RbPop /\ JournalIs(e)
    [] e.k = "journal" /\ e.cmd = "destroy" -> J!DsDeleteJournal /\ JournalIs(e)
    [] e.k = "delfail" -> J!SettleDelFail
    [] e.k = "kill" -> J!Crash
    [] e.k = "end" /\ e.cmd = "destroy" -> J!DsKeep
    \* A success settle with no journal to delete and nothing to forget writes nothing.
    [] e.k = "end" /\ e.cmd = "deploy" -> J!Settle
    [] OTHER -> FALSE

\* Consumed with no model step: the cases listed in the header.
Stutter(e) ==
  \/ e.k \in {"state", "ledger", "journal"} /\ Same(e)
  \/ e.k = "start" /\ e.cmd = "rollback" /\ jr = <<>>
  \/ e.k = "start" /\ e.cmd = "destroy" /\ ~rec
  \/ e.k = "kill" /\ pc = "idle"
  \/ e.k = "end" /\ pc = "idle"
  \/ e.k = "delfail" /\ pc = "idle"   \* the settle already took SettleDelFail at its ledger forget
  \/ e.k = "delfail" /\ e.cmd = "destroy" /\ pc = "ds"   \* a refused delete changes nothing; the destroy then keeps the record (DsKeep)
  \* A destroy's delete of a row whose resource is already gone (a killed run's
  \* row, #9215): AWS changes nothing; DsSave then drops the row.
  \/ e.k = "aws" /\ e.cmd = "destroy" /\ e.op = "delete" /\ pc = "ds"
     /\ e.pid \notin aws /\ \E r \in Res : r = e.r /\ st[r] = e.pid

\* An action when one explains the event, else a stutter: an event is never
\* left to both (TLC reports any dead end as a deadlock).
Consume ==
  /\ More
  \* The failure save is the model's FailSave, after SilentFail: never a stutter.
  /\ ~(E.k = "state" /\ E.cmd = "deploy" /\ ~E.final /\ IsFailSave(i) /\ pc = "run")
  /\ IF ENABLED Act(E) THEN Act(E) ELSE Stutter(E) /\ UNCHANGED jvars
  /\ i' = i + 1
  /\ UNCHANGED tr

\* Silent model steps (header): a failure right before what follows it, and a skip.
SilentFail ==
  /\ More /\ E.k = "state" /\ E.cmd = "deploy" /\ ~E.final
  /\ \/ IsFailSave(i)
     \* or a save no other action explains (a failure save a kill cut short)
     \/ ~Same(E) /\ ~ENABLED (J!SaveState /\ StateIs(E))
  /\ J!Fail
  /\ UNCHANGED <<tr, i>>
SilentSkip ==
  /\ \E k \in 1..Len(jr) : \E op \in jr[k].ops : J!RbAct(op) /\ rbPend' = rbPend
  /\ UNCHANGED <<tr, i>>

Finished == ~More /\ UNCHANGED <<jvars, tr, i>>

Next == Consume \/ SilentFail \/ SilentSkip \/ Finished

Spec == Init /\ [][Next]_<<jvars, tr, i>>
=============================================================================
