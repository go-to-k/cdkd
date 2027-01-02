# rollback-parallel

Integration test for [#9995](https://github.com/go-to-k/cdkd/issues/9995): a rollback reverts
resources that do not depend on each other at the same time, and keeps the order of those that do.

## Fixture

`CdkdRollbackParallel` (`lib/rollback-parallel-stack.ts`):

- v1 (default): 20 independent SSM parameters, a chain of 4 in which each reads the one before it,
  and a nested stack with 6 more.
- v2 (`ROLLBACK_PARALLEL_FAIL=true`): every value changes, 8 queues are added, and a last parameter
  breaks its own `AllowedPattern`, so the deploy fails after everything else.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1 and save every value.
2. Deploy v2 and assert it fails. Assert from the rollback's log that between 3 and 10 (its
   `--concurrency`) reverts and as many deletes ran at once and that the chain kept its order, then that every value is
   back, no added queue is left, and `cdkd diff` and `cdkd drift` report nothing.
3. Deploy v2 with `--no-rollback`, then `cdkd rollback`, with the same assertions and a limit of 20.
4. Destroy and assert that no parameter and no state record is left.
