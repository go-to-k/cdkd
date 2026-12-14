- **`cdkd deploy --aws-emulator` lets a DB cluster or instance use a parameter group from the same stack.**
  AWS Emulator's Cloud Control returned an ID that the RDS API could not
  find. In the emulator, `register-providers.ts` now selects
  `rds-parameter-group-provider.ts` for both group types. It creates the
  group and applies its settings through RDS, so `Ref` returns the name
  that RDS knows. Real AWS keeps its Cloud Control route. When the registry
  has no schema, `export` can also identify these groups by name using
  `composite-id-splitters.ts`. If an earlier
  deployment left a Cloud Control ID in emulator state, destroy and redeploy
  that emulator stack once. Unit tests cover routing and the group lifecycle.
  The `local-aws-emulator` integration test checks both references, a parameter
  update and teardown ([#8291](https://github.com/go-to-k/cdkd/issues/8291)).
