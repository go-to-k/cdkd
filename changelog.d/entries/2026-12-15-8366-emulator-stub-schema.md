- **`cdkd deploy --aws-emulator` now replaces a resource whose create-only property changed, as AWS does.**
  AWS Emulator answers `DescribeType` for the types its registry knows with a
  stub schema that carries no `createOnlyProperties`, `writeOnlyProperties`,
  `readOnlyProperties` or `tagging`, and cdkd read each missing key as "none".
  A create-only change of a type without a hand replacement rule (a renamed
  `AWS::Events::EventBus` or `AWS::Events::Connection`) was then planned as an
  in-place update: the old resource stayed and the deploy reported success.
  `describe-type.ts` now reports a schema without `additionalProperties`
  (which every published registry schema carries) under `--aws-emulator` as
  the registry miss it amounts to, so the create-only, write-only and
  read-only resolvers, stack tags, the undeclared-property check and the
  Cloud Control patch guards answer from cdkd's committed snapshots, as they
  already did for a type the emulator lacks. Real AWS is unchanged. A unit
  test drives every registry type and each `DescribeType` reader through a
  stub; the `local-aws-emulator` integration test renames an event bus and
  checks it was replaced
  ([#8366](https://github.com/go-to-k/cdkd/issues/8366)).
