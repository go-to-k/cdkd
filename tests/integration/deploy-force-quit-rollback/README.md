# deploy-force-quit-rollback

Integration test for the rollback journal a force-quit or a closed terminal
writes mid-deploy (issue
[#6894](https://github.com/go-to-k/cdkd/issues/6894)).

## Setup

- `Marker` (SSM parameter), `Queue` (SQS queue) and `Fn` (Lambda function):
  `FIXTURE_VERSION=v2` changes the parameter value, the queue's visibility
  timeout and a function environment variable, so a v2 deploy updates all
  three first.
- `Gate`, a Lambda-backed custom resource that reads all three. Its inline
  handler sleeps 90 s on `Update` before it PUTs its response to
  `ResponseURL`, which holds the deploy mid-operation.
- `After` (SSM parameter) and `AfterQueue` (SQS queue) depend on `Gate`, so an
  interrupted deploy never reaches them.

## Behavior under test

From a clean v1 stack, a v2 deploy runs in the background until state.json
records the three first updates and the custom resource's handler has logged
the start of its update, then:

1. **Two SIGINTs** (a force-quit, as a cancelled CI job sends): the deploy
   exits `130`, prints the `cdkd force-unlock` and `cdkd rollback` commands,
   and leaves `rollback-journal.json` whose newest segment is `interrupted`,
   lists the three completed updates, and lists the in-flight custom resource
   as a failed operation.
2. **A closed terminal**: the deploy runs on a pseudo-terminal (`script`),
   which the arm kills. The kernel delivers `SIGHUP`, every later write to the
   terminal fails with `EIO`, and the deploy must still write the same
   journal. Its exit code is not readable there, so the journal is the
   assertion.

After each, a `cdkd rollback` run before the unlock must refuse on the lock
and say the killed deploy's process is no longer running (issue
[#9279](https://github.com/go-to-k/cdkd/issues/9279)). Then
`cdkd force-unlock` releases the lock the force-quit leaves, and
`cdkd rollback --force` puts the parameter, the queue and the function back to
v1 and deletes the journal.

3. **SIGKILL** (issue [#9293](https://github.com/go-to-k/cdkd/issues/9293)):
   the same v2 deploy is killed outright, so it never finishes its event
   history. Its run file is stored and `index.json` does not name it, and
   `cdkd events --json` must still list it, newest, with result `UNKNOWN`.
   Nothing reverts this arm: after `cdkd force-unlock`, the destroy starts
   from the killed deploy's partly-v2 stack.

The run ends with a destroy and an orphan check.

Without the #6894 fix, arms 1 and 2 exit with no journal, and `cdkd rollback`
answers `Nothing to roll back`. Without the #9293 fix, arm 3's run is missing
from `cdkd events`.

## Run

```bash
/run-integ deploy-force-quit-rollback
```

The two 90-second custom-resource updates keep running in Lambda after the
deploy exits; their late responses land under cdkd's custom-resource response
prefix, where nothing reads them. The run waits the last one out before it
sweeps the stack's Lambda log groups and asserts none is left.
