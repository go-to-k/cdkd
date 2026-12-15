- **`cdkd deploy --aws-emulator` now publishes Lambda versions and creates aliases in the emulator.**
  AWS Emulator's Cloud Control returned an ID for `AWS::Lambda::Version` and
  `AWS::Lambda::Alias` but created neither, so the deploy succeeded while
  invoking the alias ARN in the emulator failed with a not-found error. In the
  emulator, `register-providers.ts` now selects `lambda-version-provider.ts`
  (`PublishVersion`, then the version's runtime policy, provisioned concurrency
  and scaling configuration; `DeleteFunction` on the version ARN) and
  `lambda-alias-provider.ts` (`CreateAlias` / `UpdateAlias` / `DeleteAlias`,
  its routing and provisioned concurrency, and a `CodeDeployLambdaAliasUpdate`
  under `--update-policy`), as CloudFormation does. `Ref` stays the version or
  alias ARN, both types leave the deploy's not-created warning, and real AWS
  keeps the Cloud Control route. A version or alias an earlier deploy created
  through the emulator's Cloud Control keeps that route until the emulator
  stack is destroyed and deployed again. Unit tests cover routing, the wire
  requests, updates, deletes, read-back and import; the `local-aws-emulator`
  integration test checks both versions, the alias's version, routing and
  provisioned concurrency after create and update, an invoke of the alias
  ARN, and their deletion on removal
  ([#8357](https://github.com/go-to-k/cdkd/issues/8357)).
