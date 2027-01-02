- **A list the template declares empty no longer fails the deploy when the AWS
  call refuses an empty list** (issue
  [#9986](https://github.com/go-to-k/cdkd/issues/9986), recurrence of
  [#8631](https://github.com/go-to-k/cdkd/issues/8631)). A construct that passes
  `props.indexes ?? []` to an L1 puts `[]` in the template. CloudFormation
  deploys it as if the property were left out; cdkd sent it, AWS answered with a
  validation error and the stack rolled back. It happened to the index lists and
  an index's `NonKeyAttributes` of a DynamoDB table, `ReplicaRegions` of a
  secret, `SubjectAlternativeNames` of a certificate, `Tags` of a trail and an
  FSx file system, `RoutingRules` of a website bucket, `AvailabilityZones` of an
  Auto Scaling group, `ShareRules` of a Data Lifecycle Manager schedule and
  `SnapshotArns` of a cache cluster. These
  lists are now left out of the call, and state keeps what the template declares,
  so `diff` and `drift` stay clean. An empty list that means something, such as
  Glue `CreateTableDefaultPermissions`, is still sent.
  Changed: `src/provisioning/refused-empty-lists.ts` and the create and update
  paths of these types.
  Tests: `tests/unit/provisioning/refused-empty-lists-9986.test.ts`, and the SDK
  wire tests now record every empty list a create sends
  (`sdk-wire-empty-lists.ts`); integ `declared-empty-lists`.
