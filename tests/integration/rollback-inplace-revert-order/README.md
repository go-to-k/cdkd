# rollback-inplace-revert-order

Integration test for [#7377](https://github.com/go-to-k/cdkd/issues/7377): a
failed deploy's automatic rollback reverts an in-place update after the
in-place reverts of what its old record depends on, as CloudFormation's
`UPDATE_ROLLBACK` does. The dependency is followed through records the deploy
did not change: the stream mapping reads the function, whose record depends on
the role's default policy.

## Fixture

`CdkdRollbackInPlaceRevertOrder` (`lib/rollback-inplace-revert-order-stack.ts`):

- v1 (default): a DynamoDB stream mapping with an OnFailure SQS destination, an
  `eventName: INSERT` filter, bisect and 2 retries. The default policy grants
  `sqs:SendMessage` on the destination.
- v2 (`ROLLBACK_ORDER_FAIL=true`): the mapping without those settings (the
  policy drops its SQS statement first, then the mapping updates), plus an
  `AWS::SQS::Queue` with `MessageRetentionPeriod: 10` (valid range
  `[60, 1209600]`) that depends on everything else and fails last.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1. Assert the mapping's destination, filter, bisect and retries.
2. Deploy v2 and assert it fails. Assert the rollback restored the policy and
   the mapping (the premise), no rollback op failed, the mapping is back to v1's
   settings, no queue is left, and `cdkd drift` is clean.
3. Destroy and assert the function and the state record are gone, then sweep
   the state prefix's object versions.

Before the fix the mapping was restored before the policy, AWS refused its
destination, and it was left on v2's settings.
