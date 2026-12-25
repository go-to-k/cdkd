# destroy-force-quit-inflight

Integration test for a `cdkd destroy` stopped while deletes are in flight
(issue [#9194](https://github.com/go-to-k/cdkd/issues/9194)).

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

Finally a destroy runs to completion and every resource and `state.json` are
asserted gone.
