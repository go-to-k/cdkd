- **A rollback sets a failed update back after the resources it depends on** (issue
  [#10010](https://github.com/go-to-k/cdkd/issues/10010)). When an update failed after AWS had
  accepted it, the rollback reverted that resource first and the completed operations after it. An
  ECS service whose deploy also changed its target group's health check was put back while the
  target group still had the new check, so its old tasks were stopped as unhealthy and the
  rollback waited 10 minutes for a service that could not settle. The in-place reverts the failed
  resource's old configuration depends on, and the policies of the role it uses, now go first, in
  the automatic rollback, in `cdkd rollback --revert-failed` and in the revert of a nested stack. CloudFormation uses the same
  order. What the deploy replaced or created still comes after, and so does a revert that waits
  for one of those. When AWS says that such a resource is still in use, cdkd sends its revert
  again right after the failed update's own revert (not for an ECS service, a parameter or a
  secret).
  Changed: `src/deployment/rollback-executor/{reverts-ahead,reverts-ahead-run,replay-completed,replay-options,replay-wave}.ts`,
  `src/deployment/deploy-engine/rollback/perform.ts`, `src/deployment/nested-child-{journal,failed-passes}.ts`, `src/cli/commands/rollback/{segment-finish,replay}.ts`.
  Tests: `tests/unit/deployment/rollback-reverts-ahead.test.ts`,
  `tests/unit/cli/rollback-failed-update-order-10010.test.ts`,
  `specs/tla/failed-update-order/`; integ `rollback-failed-update-order`.
