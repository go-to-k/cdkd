- **`cdkd deploy --aws-emulator` now adds a database's connection information to an attached secret.**
  AWS Emulator's Cloud Control returned an ID for
  `AWS::SecretsManager::SecretTargetAttachment` but never changed the secret,
  so the deploy succeeded while the secret held no `host` or `port`. In the
  emulator, `register-providers.ts` now selects
  `secretsmanager-secret-target-attachment-provider.ts`. It reads the target
  (RDS or DocumentDB cluster or instance, Redshift cluster, Redshift
  Serverless namespace) and merges `engine`, `host`, `port` and the target's
  identifier into the secret's JSON with `PutSecretValue`, as CloudFormation
  does. Moving the attachment replaces the old target's keys, removing it
  removes them, and renaming it keeps the new record's keys (a delete that
  cannot read the remaining record's target fails and writes nothing). `Ref` stays the secret ARN. A DocumentDB elastic cluster
  target is left unchanged with a warning. Real AWS keeps its Cloud Control
  route. An attachment an earlier deploy created through the emulator's Cloud
  Control keeps that route until the emulator stack is destroyed and deployed
  again. The secret's value never reaches state, logs or error messages.
  Unit tests cover routing, every target type, updates, deletes and
  read-back, a property test and `specs/tla/secret-attachment` the rename;
  the `local-aws-emulator` integration test checks the keys after the attach,
  the move, the rename and the removal, and a DocumentDB cluster's secret
  ([#8349](https://github.com/go-to-k/cdkd/issues/8349)).
