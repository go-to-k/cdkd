# deploy-first-force-quit

Integration test for a stack's FIRST deploy being force-quit (issue
[#7421](https://github.com/go-to-k/cdkd/issues/7421)).

## Setup

- `Marker` (SSM parameter) and `Queue` (SQS queue), no dependencies.
- `Gate`, a Lambda-backed custom resource that depends on both. Its inline
  handler logs `GATE_CREATE_START` and sleeps 90 s on `Create` before it PUTs
  its response to `ResponseURL`, which holds the deploy mid-operation.
- `After` (SSM parameter) depends on `Gate`, so an interrupted deploy never
  reaches it.

## Behavior under test

From NO prior state (`state.json` asserted absent), a first `cdkd deploy` runs
in the background until `state.json` records `Marker` and `Queue` and the
handler has logged `GATE_CREATE_START`. That `state.json` exists while the
deploy is still running is the regression assertion: before the fix a first
deploy wrote no state until it finished, so only `rollback-journal.json`
existed. Then:

1. **Two SIGINTs** (a force-quit, as a cancelled CI job sends): the deploy
   exits `130` and prints the `cdkd rollback` command.
2. `state.json` still records `Marker` and `Queue`, and the journal's newest
   segment is `interrupted` with `initialDeploy: true`.
3. `cdkd force-unlock`, then `cdkd rollback --force` exits `0` (before the
   fix: `No state found`, exit 1), the parameter and the queue are gone, and
   `state.json` is gone (a fully unwound first deploy deletes it).

## Run

```bash
/run-integ deploy-first-force-quit
```

The 90-second custom-resource Create keeps running in Lambda after the deploy
exits; the run waits it out before it sweeps the stack's Lambda log groups and
asserts none is left.
