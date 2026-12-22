------------------------- MODULE CdkdTableTags --------------------------
(* #8354. A deploy has just changed table tags. Rollback removes the new
   keys and restores the old ones, then a destroy can follow immediately.
   Each accepted write can leave the next call blocked even with an ACTIVE
   table. A rejected request has no effect. AWS reported the same condition
   for UntagResource and DeleteTable. We assume TagResource can see it too.

   Cited files:
     src/provisioning/dynamodb-tag-conflict.ts

   Send and the retry budget: dynamodb-tag-conflict.ts#sendAfterTableTags.
   The tag-conflict wait and deadline check: dynamodb-tag-conflict.ts#sendAfterTableTags.
   Each tick abstracts one backoff. Bound is a sample of the conflict
   lengths the retry budget covers, not an AWS guarantee. A busy spell
   longer than the sample, timeout, or interrupt can still fail the run.
   The table identity remains fixed here. Before a delayed DeleteTable,
   the caller checks the live TableId. A mismatch stops the retry, covered
   with the interrupt and budget cases by provider tests.
   The property test exercises the same sequence with scripted refusals. *)
EXTENDS Naturals, Sequences

CONSTANTS Bound, Budget
VARIABLES pending, retries, done, status
vars == <<pending, retries, done, status>>
Calls == <<"untag", "tag", "delete">>

Init == /\ pending \in 0..Bound
        /\ retries = 0
        /\ done = <<>>
        /\ status = "running"

Send == /\ status = "running"
        /\ IF pending = 0
              THEN /\ done' = Append(done, Calls[Len(done)+1])
                   /\ retries' = 0
                   /\ pending' \in 0..Bound
                   /\ status' = IF done' = Calls THEN "ok" ELSE "running"
              ELSE /\ UNCHANGED done
                   /\ IF retries < Budget
                         THEN /\ retries' = retries + 1
                              /\ pending' = pending - 1
                              /\ UNCHANGED status
                         ELSE /\ status' = "failed"
                              /\ UNCHANGED <<pending, retries>>

Spec == Init /\ [][Send \/ (status # "running" /\ UNCHANGED vars)]_vars
TypeOK == /\ pending \in 0..Bound /\ retries \in 0..Budget
          /\ done \in {SubSeq(Calls, 1, n) : n \in 0..Len(Calls)}
          /\ status \in {"running", "failed", "ok"}
FinishTagChanges == /\ status # "failed"
                    /\ (status = "ok") = (done = Calls)
=========================================================================
