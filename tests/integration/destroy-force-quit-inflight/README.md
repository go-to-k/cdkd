# destroy-force-quit-inflight

Integration test for a `cdkd destroy` stopped while deletes are in flight
(issue [#9194](https://github.com/go-to-k/cdkd/issues/9194)), and for a
`cdkd deploy` stopped while its cleanup deletes a resource removed from the
template (issue [#9207](https://github.com/go-to-k/cdkd/issues/9207)), or
while a replacement deletes the old resource before the new one is recorded
(issue [#9227](https://github.com/go-to-k/cdkd/issues/9227)).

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
then for the deploy's own first `DELETING` poll of the stream (`--verbose`), and stop the deploy
(force-quit: exit `130`; `kill -KILL`: exit `137`). `state.json` must keep the
stream's record named by a `destroyUnsettled` marker with `by: "deploy"` (the
force-quit narrows `inFlight` to the stream alone). After the stream's delete
settles, a deploy with the stream back must print exactly one
`was deleted by an earlier cdkd deploy or rollback; re-creating it.` line, the stream
must exist, and `state.json` must carry no marker. The marker verdict is
checked after the re-add, so a pre-fix run fails on its symptom: the deploy
reports no changes and the stream stays missing.
`CDKD_INTEG_REMOVAL_STOP_MODES` (`force-quit`, `kill`) runs one arm alone, and
`none` for either variable skips that group, so
`CDKD_INTEG_DESTROY_STOP_MODES=none CDKD_INTEG_REMOVAL_STOP_MODES=kill` runs the
removal kill arm by itself.

Then two replacement arms each deploy with `CDKD_TEST_TABLE_KEY=pk2` (the
table's create-only partition key changed) under `--replace
--force-stateful-recreation` in the background: the create-first attempt
collides with the table's explicit name, so cdkd deletes the old table first.
Each waits for `Create-first collided with the existing resource's name` and
then for the deploy's own first `DELETING` poll of the table, and stops the deploy (`kill
-KILL`: exit `137`; force-quit: exit `130`). A table keyed `pk2` at that point
fails the arm (the stop missed the window). `state.json` must keep the table's
record named by a `destroyUnsettled` marker with `by: "deploy"`. After the
delete settles, a deploy with the key change reverted must print exactly one
`was deleted by an earlier cdkd deploy or rollback; re-creating it.` line, the table must
exist keyed `pk`, and `state.json` must carry no marker. The marker verdict is
checked last, so a pre-fix run fails on its symptom: the deploy reports no
changes and the table stays missing. `CDKD_INTEG_REPLACE_STOP_MODES` (`kill`,
`force-quit`, `none`) selects them, so
`CDKD_INTEG_DESTROY_STOP_MODES=none CDKD_INTEG_REMOVAL_STOP_MODES=none CDKD_INTEG_REPLACE_STOP_MODES=kill`
runs the replacement kill arm by itself.

Then an automatic-rollback arm (issue
[#9242](https://github.com/go-to-k/cdkd/issues/9242)) deploys with
`CDKD_TEST_ROLLBACK=true`: it adds a Kinesis stream `RbStream`, sets the
queue's `VisibilityTimeout` to 60 (the queue now depends on `RbStream`) and
adds a queue `RbBad` whose `MessageRetentionPeriod` AWS refuses. The automatic
rollback reverts the queue, then deletes `RbStream`; the arm waits for
`Rollback: Deleting created resource RbStream` and then for the deploy's own
first `DELETING` poll of it, then stops the deploy with `kill -KILL` (exit
`137`). The log must show the queue `restored successfully` before the stop.
`state.json` must keep `RbStream`'s record named by a `destroyUnsettled`
marker with `by: "deploy"`, and the queue's record must already be reverted.
After the delete settles, `cdkd diff --json` with the fix-forward template
must plan `RbStream` as a `CREATE` and the queue as an `UPDATE`, and a
fix-forward deploy (`CDKD_TEST_ROLLBACK_FIXED=true` makes `RbBad` valid) must
print exactly one
`was deleted by an earlier cdkd deploy or rollback; re-creating it.` line, `RbStream` must
be `ACTIVE`, the queue's `VisibilityTimeout` must read 60 in AWS, and
`state.json` must carry no marker. The marker verdict is checked after that,
so a pre-fix run fails on its symptom: the deploy reports `RbStream` and the
queue unchanged, the stream stays missing and the queue keeps 30. A deploy of
the base template then removes the arm's resources.
`CDKD_INTEG_ROLLBACK_STOP_MODES` (`kill`, `none`) selects it, so
`CDKD_INTEG_DESTROY_STOP_MODES=none CDKD_INTEG_REMOVAL_STOP_MODES=none CDKD_INTEG_REPLACE_STOP_MODES=none`
runs the rollback arm by itself.

Then a re-adopt arm (issue [#9331](https://github.com/go-to-k/cdkd/issues/9331))
deploys with `CDKD_TEST_READOPT=true` (adds a Kinesis stream `RaStream` named
`...-ra-stream-v1`), then with `CDKD_TEST_READOPT_RENAME=true` too: the stream is
renamed to `...-ra-stream-v2` (a create-first replacement whose old stream's
delete waits for a success) and a queue `RaBad` AWS refuses is added. The
automatic rollback re-adopts the old stream and deletes the new one; the arm
waits for `Rollback: Reversing replacement of RaStream` and then for the deploy's
own first `DELETING` poll of the new stream, then stops the deploy with `kill -KILL`
(exit `137`) before `Rollback: RaStream restored to the surviving old
resource`. `state.json` must record `RaStream` as the old stream and list the
new one in `supersededResources`. After the delete settles, a deploy of the
template before the rename must succeed without re-creating `RaStream`: the
old stream keeps its creation timestamp and its record, the new stream and
`RaBad` are gone, and `state.json` lists no superseded copy and carries no
marker. The record verdict is checked after that deploy, so a pre-fix run
fails on its symptom: the deploy drops the record, creates the stream again
and collides with the old stream's name. A deploy of the base template then
removes the arm's stream. `CDKD_INTEG_READOPT_STOP_MODES` (`kill`, `none`)
selects it.

Then an in-update replacement arm (issue
[#9386](https://github.com/go-to-k/cdkd/issues/9386)) creates a Secrets Manager
secret (a per-run name) holding `v1` and deploys with `CDKD_TEST_IN_UPDATE=true`,
adding an IAM role `IuRole` named `...-iu-role-{{resolve:secretsmanager:...}}`
with 25 inline policies. It then sets the secret to `v2` and deploys with
`CDKD_TEST_IN_UPDATE_RENAME=true` too (`MaxSessionDuration` changes). The plan
does not resolve a secret, so it sees an in-place update and no rename: the role
provider meets the new name, creates `...-iu-role-v2` and deletes
`...-iu-role-v1` inside its own `update()`, stripping the 25 policies first.
The arm polls `state.json` until the save before that delete is there (the
record on the new role, or before the fix the `destroyUnsettled` marker), stops
the deploy with `kill -KILL` (exit `137`) and requires the `--verbose` line
`RoleName changed, replacing role:`, which only the provider's own replacement
prints. `state.json` must record `IuRole` as the new role and list the old one
in `supersededResources`. A deploy of the same template must then succeed: the
new role keeps its `RoleId`, the old one is gone, and `state.json` lists no
superseded copy and carries no marker. The record verdict is checked after that
deploy, so a pre-fix run fails on its symptom: the deploy creates the new role
again over the name the untracked copy holds. A deploy of the base template
removes the role, and the secret is deleted. The OK line names where the stop
landed (before or after the old role's delete).
`CDKD_INTEG_IN_UPDATE_STOP_MODES` (`kill`, `none`) selects it.

Then the in-update arm runs again under `UpdateReplacePolicy: Retain` (issue
[#9397](https://github.com/go-to-k/cdkd/issues/9397)): with a fresh secret holding
`v1` it deploys `IuRole` with `CDKD_TEST_IN_UPDATE_RETAIN=true`, sets the secret
to `v2` and deploys the renamed template under `--verbose`. The provider's
replacement line must print, and no line of that deploy may name either role
(the two-character secret only the operation's own bags can find, issue
[#9403](https://github.com/go-to-k/cdkd/issues/9403)); the deploy must warn that
the old role is retained; `...-iu-role-v1` must keep its `RoleId`; and
`state.json` must record `IuRole` as `...-iu-role-v2` with no superseded entry or
marker naming the old one. After the final destroy, `...-iu-role-v2` must be
gone and `...-iu-role-v1` still live, as CloudFormation leaves a Retain
survivor; the fixture then deletes it and its policies itself, and the secret.
`CDKD_INTEG_IN_UPDATE_RETAIN_MODES` (`retain`, `none`) selects it.

Finally a destroy runs to completion and every resource and `state.json` are
asserted gone.
