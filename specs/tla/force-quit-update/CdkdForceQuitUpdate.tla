------------------------- MODULE CdkdForceQuitUpdate -------------------------
(* A deploy force-quit while Cloud Control runs one of its updates, and the next
   command on that resource (#9940): a deploy of the original template, or
   `cdkd rollback --revert-failed`.  Measured on a replication group: AWS went on
   and applied the update minutes after cdkd had exited.  The next deploy said
   the resource was unchanged, and a rollback was refused ("Concurrent operation
   found") while the update ran.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/execute/force-quit-flush.ts
     src/deployment/resent-updates.ts
     src/provisioning/cloud-control/running-operation.ts

   Code map:
     ForceQuit  force-quit-flush.ts#inFlightOperationsAsFailed.  Noted is the
                code: the journal says AWS accepted the update.  FALSE is main
                before #9940, which noted it for SDK providers only.
     Plan       a deploy sends the record's values again only for a noted update
                (resent-updates.ts#updatesToResend); a rollback always does.
     Send       Cloud Control refuses it while the earlier one runs.  Waits is
                the code: running-operation.ts#sendPastRunningOperation waits for
                the request the refusal names, then sends again.
     Land       AWS ends the interrupted update, applied or not, at any time.

   Abstraction: one resource, one property, and a wait that always sees the end.
   The resource deadline also ends it.  Ctrl-C, an unreadable request, another
   caller's create and a resource kept busy end it with the refusal (unit-pinned:
   cloud-control-running-operation-9940.test.ts).  Noted stands for an answer
   AWS gave before the journal was written; one that arrives during the write is
   added to it (deploy-engine-force-quit-late-outcome-7528.test.ts).  An update
   --resource-timeout ends in a --no-rollback deploy meets the same next command;
   when its answer or its success may arrive is unit-pinned on every route
   (unfinished-update-evidence-9944.test.ts). *)

CONSTANTS Noted, Waits

VARIABLES live, running, phase, command, journaled, result

vars == <<live, running, phase, command, journaled, result>>

Init == /\ live = "old" /\ running = TRUE /\ phase = "deploying"
        /\ command \in {"deploy", "rollback"} /\ journaled = FALSE /\ result = "none"

Land == /\ running /\ running' = FALSE /\ live' \in {live, "new"}
        /\ UNCHANGED <<phase, command, journaled, result>>

ForceQuit == /\ phase = "deploying" /\ running
             /\ phase' = "quit" /\ journaled' = Noted
             /\ UNCHANGED <<live, running, command, result>>

Plan == /\ phase = "quit"
        /\ IF command = "rollback" \/ journaled
             THEN phase' = "send" /\ UNCHANGED result
             ELSE phase' = "done" /\ result' = "ok"
        /\ UNCHANGED <<live, running, command, journaled>>

Send == /\ phase = "send"
        /\ IF running
             THEN ~Waits /\ phase' = "done" /\ result' = "failed" /\ UNCHANGED live
             ELSE phase' = "done" /\ result' = "ok" /\ live' = "old"
        /\ UNCHANGED <<running, command, journaled>>

Next == Land \/ ForceQuit \/ Plan \/ Send

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == /\ live \in {"old", "new"} /\ running \in BOOLEAN /\ journaled \in BOOLEAN
          /\ phase \in {"deploying", "quit", "send", "done"}
          /\ command \in {"deploy", "rollback"} /\ result \in {"none", "ok", "failed"}

(* A command that succeeded leaves AWS on the values it was asked for. *)
SuccessIsDeployed == result = "ok" /\ ~running => live = "old"

NeverRefused == result # "failed"
=============================================================================
