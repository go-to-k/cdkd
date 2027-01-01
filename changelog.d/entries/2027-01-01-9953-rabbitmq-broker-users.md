- **A RabbitMQ broker can be updated again** (issue
  [#9953](https://github.com/go-to-k/cdkd/issues/9953), recurrence of
  [#6788](https://github.com/go-to-k/cdkd/issues/6788)). When the configuration
  of an `AWS::AmazonMQ::Broker` changed, cdkd sent its unchanged `Users` again,
  and AWS refuses an update of a RabbitMQ broker that holds `Users`. The deploy
  failed, and so did the rollback and every later deploy. cdkd now leaves an
  unchanged `Users` of a RabbitMQ broker out of every update, also in a stack
  that an earlier version left failing. A changed user still fails, as with
  CloudFormation. When cdkd cannot tell whether a `NoEcho` password changed, it
  leaves `Users` out and prints a warning.
  For any type on Cloud Control, when AWS refuses an update as invalid because
  it cannot hold an unchanged write-only property, and the type's handler is
  known to keep the property when it is left out, cdkd now sends the update once
  more without it.
  Changed: `src/provisioning/write-only-refused-on-update.ts`,
  `src/provisioning/cloud-control/unchanged-write-only-resend.ts`.
  Tests: `tests/unit/provisioning/rabbitmq-users-not-resent-9953.test.ts`,
  `tests/unit/provisioning/unchanged-write-only-refused-population-9953.test.ts`;
  integ `amazonmq-rabbitmq-update`.
