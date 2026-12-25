# destroy-force-quit-inflight

Integration test for a `cdkd destroy` stopped while deletes are in flight
(issue [#9194](https://github.com/go-to-k/cdkd/issues/9194)), and for a
`cdkd deploy` stopped while its cleanup deletes a resource removed from the
template (issue [#9207](https://github.com/go-to-k/cdkd/issues/9207)).

## Setup

The issue's app: a DynamoDB table and a Kinesis stream (both deletes wait
until AWS reports the resource gone, so a stop lands mid-delete), an SQS queue,
a role with an inline policy granting send on it, a schedule group and a
disabled schedule targeting the queue. Every name is explicit so the teardown
sweep can find leftovers.

## Behavior under test

After a deploy, two arms each run a destroy in the background until the first
resource prints `deleted`, then stop it:

1. **`kill -KILL`**: exit `137`. `state.json` carries `destroyUnsettled` with
   no `inFlight` (every record suspect: a kill writes nothing).
2. **Two SIGINTs** (force-quit): exit `130`, the force-quit line printed, and
   `destroyUnsettled.inFlight` names at least one delete in flight.

Each arm then waits until the table and the stream leave `DELETING` (a
resource still deleting reads as present), runs `cdkd force-unlock` when the
lock is still held, and deploys. The deploy must print at least one
`was deleted by an interrupted cdkd destroy; re-creating it.` line, every
resource must exist in AWS (table and stream `ACTIVE`), and `state.json` must
record each declared type and mark no longer every record suspect (records AWS
still reports stay named for the next deploy). `CDKD_INTEG_DESTROY_STOP_MODES`
(`kill`, `force-quit`) runs one arm alone. When the interrupted destroy had
already deleted the queue, the arm waits 65 s, since SQS holds a deleted
queue's name for 60 s. Before the fix the
deploy reported the deleted resources unchanged and the stream was missing.

Then two removal-cleanup arms each deploy with `CDKD_TEST_DROP_STREAM=true`
(the stream removed) in the background, wait for `Deleting 1 resource(s)` and
for AWS to report the stream no longer `ACTIVE`, and stop the deploy
(force-quit: exit `130`; `kill -KILL`: exit `137`). `state.json` must keep the
stream's record named by a `destroyUnsettled` marker with `by: "deploy"` (the
force-quit narrows `inFlight` to the stream alone). After the stream's delete
settles, a deploy with the stream back must print exactly one
`was deleted by an earlier cdkd deploy; re-creating it.` line, the stream
must exist, and `state.json` must carry no marker. The marker verdict is
checked after the re-add, so a pre-fix run fails on its symptom: the deploy
reports no changes and the stream stays missing.
`CDKD_INTEG_REMOVAL_STOP_MODES` (`force-quit`, `kill`) runs one arm alone, and
`none` for either variable skips that group, so
`CDKD_INTEG_DESTROY_STOP_MODES=none CDKD_INTEG_REMOVAL_STOP_MODES=kill` runs the
removal kill arm by itself.

Finally a destroy runs to completion and every resource and `state.json` are
asserted gone.
