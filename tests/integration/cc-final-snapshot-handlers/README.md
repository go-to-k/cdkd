# Cloud Control final-snapshot handlers (`cc-final-snapshot-handlers`)

Issue #4029. Three snapshot-capable resources, each routed through Cloud Control
and each with `DeletionPolicy: Delete`:

- an Aurora PostgreSQL cluster that is a member of an `AWS::RDS::GlobalCluster`;
- a Neptune cluster (`CopyTagsToSnapshot` routes it through Cloud Control);
- a Redis `AWS::ElastiCache::CacheCluster`, moved onto Cloud Control in phase 2
  with `--recreate-via-cc-api`.

A fourth, `SnapCache` (go-to-k/cdkd#7915), is a Redis cache cluster moved onto
Cloud Control the same way but declaring `DeletionPolicy: Snapshot`. Destroy
must hand it to ElastiCache with cdkd's final snapshot instead of refusing it.

Two DocumentDB clusters (go-to-k/cdkd#8543) move onto Cloud Control the same
way, deletion protection turned on by the move. `SnapDocDB` declares
`DeletionPolicy: Snapshot`: destroy must hand it to DocumentDB with cdkd's final
snapshot, `cdkd-ccfs-snapdocdb-final-*`, which the run asserts and then deletes.
`ProtDocDB` declares `DeletionPolicy: Delete`: `destroy --remove-protection` must
hand it to the DocumentDB SDK provider, which lifts the protection, and leave no
snapshot.

`verify.sh` deploys, asserts the routing and the recorded policies, destroys, and
fails if any of the three has a snapshot created after the run began, or if
`SnapCache` does not have exactly one, cdkd's `cdkd-ccfs-snapcache-final-*`. Cleanup
deletes any such snapshot. Before the fix, the Aurora and Neptune handlers each
left one; the cache handler left none.

`Cache` also declares a `NotificationTopicArn` (go-to-k/cdkd#8740): AWS may
drop it at create, so phase 2b runs a tag-only Cloud Control update and asserts
the notification is on afterwards, as CloudFormation's next update turns it on.

The Aurora master password is a generated Secrets Manager secret resolved
through a dynamic reference, so the run sweeps the state bucket's object
versions.

Runtime: roughly 35 minutes, mostly the Aurora and ElastiCache creates and the DocumentDB moves.
