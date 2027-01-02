- **A rollback reverts resources that do not depend on each other at the same time** (issue
  [#9995](https://github.com/go-to-k/cdkd/issues/9995)). It reverted one resource at a time, each
  with its own read-back and state save, so the rollback of a stack with 353 resources took 11
  minutes where CloudFormation takes under 2. Neighbouring in-place reverts, and neighbouring
  deletes of created resources, now run together, up to `--concurrency` at once (20 for
  `cdkd rollback`), in the automatic rollback, in `cdkd rollback` and in a nested stack. A step
  still waits for every earlier step it was ordered after: a dependency in the old or the new
  record, a delete-order rule, a name or number one resource gives up and another takes back, a
  shared inline policy name. It also waits
  for one that may hold the same AWS object (a route, a security group rule, a record set) or that
  it names by a literal name or ARN, and a step that raises an amount waits for one of the same
  service that lowers one (a shared limit). Replacements, custom resources, nested stacks, IAM users,
  access keys, AppSync schemas, regenerated secrets,
  account-wide settings and reverts that move a revision still run
  alone, in the same place. State saves of steps that finish
  together are one save. A step AWS refuses beside others runs once more after the
  steps ahead of it. An interrupt starts no further step.
  Changed: `src/deployment/rollback-executor/{replay-wave,replay-completed,replay-options,shared-saves,reversal-stamp,left-live-seed}.ts`,
  `src/deployment/inline-policy-claims{,/order-reversals}.ts`,
  `src/deployment/deploy-engine/rollback/{perform,step-saves}.ts`, `src/deployment/nested-child-journal.ts`,
  `src/cli/commands/rollback/replay.ts`, `src/state/s3-state-backend{,/journal-turn}.ts`.
  Tests: `tests/unit/deployment/rollback-wave{s,-wiring}-9995.test.ts`, `specs/tla/rollback-order/`; integ
  `rollback-parallel`.
