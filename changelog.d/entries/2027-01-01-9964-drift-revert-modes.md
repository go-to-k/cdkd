- **`cdkd drift --revert` undoes a mode switched outside cdkd** (issue
  [#9964](https://github.com/go-to-k/cdkd/issues/9964)). Moving a resource to
  another mode by hand also sets or clears settings that exist in one mode only.
  The revert refused an SQS queue moved between SSE-SQS and SSE-KMS, a Kinesis
  stream's capacity mode, an EFS file system's throughput mode, an Auto Scaling
  group moved between a launch template and a mixed instances policy, an
  EventBridge rule moved between a schedule and a pattern, and a CloudWatch alarm
  moved to a percentile. After a deploy of another property the recorded baseline
  held settings of both modes: drift then reported a difference that was not there,
  and the revert of a DynamoDB table failed every time. The mode is now the one the
  template's properties name, the revert leaves out the settings of the other, and
  a deploy records only one mode. A baseline an older version recorded with both is
  read as one. An ECS service's launch type still cannot be restored in place.
  Changed: `src/provisioning/exclusive-modes.ts`,
  `src/cli/commands/drift/{detect,revert-outcome,revert-unset-keys}.ts`,
  `src/deployment/{expected-baseline,one-mode-baseline}.ts`,
  `src/provisioning/providers/dynamodb-table-provider.ts`,
  `src/provisioning/unset-revert-verdicts.ts`.
  Tests: `tests/unit/provisioning/exclusive-modes-9964.test.ts`; integ
  `drift-revert-exclusive-modes`.
