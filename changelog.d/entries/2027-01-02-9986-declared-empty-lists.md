- **A declared empty list that AWS refuses no longer fails the deploy** (issue
  [#9986](https://github.com/go-to-k/cdkd/issues/9986), recurrence of
  [#8631](https://github.com/go-to-k/cdkd/issues/8631)). A construct that passes
  `props.indexes ?? []` to an L1 puts `[]` in the template. CloudFormation
  deploys it as if the property were left out; cdkd sent it, AWS answered with a
  validation error and the stack rolled back. It happened to the index lists and
  an index's `NonKeyAttributes` of a DynamoDB table, `ReplicaRegions` of a
  secret, `SubjectAlternativeNames` of a certificate, `Tags` of a trail and an
  FSx file system, `RoutingRules` of a website bucket, `AvailabilityZones` of an
  Auto Scaling group, `ShareRules` of a Data Lifecycle Manager schedule,
  `SnapshotArns` of a cache cluster, `AvailabilityZoneAddresses` of a NAT
  gateway, `DnsRecords` of a Cloud Map service and `Users` of a group
  membership. These lists now count as left out, and state keeps what the
  template declares, so a deploy without a change stays clean. Removing an empty
  `SnapshotArns` no longer plans to replace the cache cluster. An empty list that
  means something, such as Glue `CreateTableDefaultPermissions`, is still sent.
  Other lists, on these types too, may still be refused; the test ledger names the
  ones not yet measured.
  Changed: `src/provisioning/refused-empty-lists.ts`, the create and update paths
  of these types, and the replacement plan for these lists.
  Tests: `tests/unit/provisioning/refused-empty-lists-9986.test.ts`, and the SDK
  wire tests now record the empty lists their creates send
  (`sdk-wire-empty-lists.ts`); integ `declared-empty-lists`.
