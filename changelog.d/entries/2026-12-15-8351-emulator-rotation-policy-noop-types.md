- **`cdkd deploy --aws-emulator` now turns on a secret's rotation and attaches its resource policy, and warns about types the emulator stores without creating.**
  AWS Emulator's Cloud Control returned an ID for
  `AWS::SecretsManager::RotationSchedule` and `AWS::SecretsManager::ResourcePolicy`
  but applied neither, so the deploy succeeded while the secret had no
  rotation and no policy. In the emulator, `register-providers.ts` now selects
  `secretsmanager-rotation-schedule-provider.ts` (`RotateSecret`, rotating at
  once unless `RotateImmediatelyOnUpdate` is `false`; `CancelRotateSecret` on
  removal) and `secretsmanager-resource-policy-provider.ts` (`PutResourcePolicy`
  blocking public policies unless `BlockPublicPolicy` is `false`;
  `DeleteResourcePolicy` on removal), as CloudFormation does; a renamed
  construct keeps its policy or rotation. `Ref` stays the secret ARN, and real AWS keeps the Cloud
  Control route. A `HostedRotationLambda` has no function in the emulator: cdkd
  warns, and enables rotation only when `RotationLambdaARN` is declared too.
  A resource an earlier deploy created through the emulator's Cloud Control
  keeps that route until the emulator stack is destroyed and deployed again.
  Under `--aws-emulator`, a deploy now also warns, before any change, for each
  type in `emulator-cc-noop-types.ts`: types measured to be stored by the
  emulator's Cloud Control without being created (`AWS::Lambda::Version`,
  `AWS::Lambda::Alias`, `AWS::Logs::MetricFilter`, `AWS::Redshift::Cluster` and
  others), naming the resources that will not exist, and lists once the
  Cloud Control types measured neither way as not verified on AWS Emulator.
  Unit tests cover routing,
  the wire requests, updates, deletes, read-back and the warning; the
  `local-aws-emulator` integration test checks rotation and the policy after
  create, update and removal, and the warning for a Step Functions activity
  ([#8351](https://github.com/go-to-k/cdkd/issues/8351)).
