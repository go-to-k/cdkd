# rollback-inplace-revert-order

Integration test for [#7377](https://github.com/go-to-k/cdkd/issues/7377) and
[#7535](https://github.com/go-to-k/cdkd/issues/7535): a
failed deploy's automatic rollback reverts an in-place update after the
in-place reverts of what its old record depends on, as CloudFormation's
`UPDATE_ROLLBACK` does. The dependency is followed through records the deploy
did not change: the stream mapping reads the function, whose record depends on
the role's default policy. When the dependent cannot move after the dependency
(#7535: the function must leave a layer version the layer's reversal deletes),
the dependency's revert moves ahead of it instead.

## Fixture

`CdkdRollbackInPlaceRevertOrder` (`lib/rollback-inplace-revert-order-stack.ts`):

- v1 (default): a DynamoDB stream mapping with an OnFailure SQS destination, an
  `eventName: INSERT` filter, bisect and 2 retries. The default policy grants
  `sqs:SendMessage` on the destination. A second function uses a layer
  (`layer-v1/`) and sends failed async invocations to an SQS queue, with 2
  retries. A third function shares the second one's role, so it also depends
  on that role's default policy.
- v2 (`ROLLBACK_ORDER_FAIL=true`): the mapping without those settings (the
  policy drops its SQS statement first, then the mapping updates), plus an
  `AWS::SQS::Queue` with `MessageRetentionPeriod: 10` (valid range
  `[60, 1209600]`) that depends on everything else and fails last. The second
  function's layer content changes (`layer-v2/`, a replacement) and its
  failures go to an SNS topic with 0 retries. The third function is renamed
  (a replacement), so the policy can neither pass its reversal nor let the
  second function move after the layer's.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1. Assert the mapping's destination, filter, bisect and retries,
   and the second function's async destination, retries and layer.
2. Deploy v2 and assert it fails. Assert the rollback restored both policies,
   the mapping and the event invoke config and reversed the layer and the
   renamed function (the premise), no rollback op failed, every v1 value is back, no queue is left,
   and `cdkd drift` is clean.
3. Deploy v2 with `--no-rollback`, then `cdkd rollback`, with the same
   assertions.
4. Destroy and assert the function and the state record are gone, then sweep
   the state prefix's object versions.

Before the #7377 fix the mapping was restored before the policy, AWS refused
its destination, and it was left on v2's settings. Before the #7535 fix the
second function's policy was restored last, and its event invoke config was
left on v2's SNS destination and retries.
