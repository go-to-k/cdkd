# elasticache-replicationgroup-getatt

Failure-seeking integration test for cdkd's **Cloud Control API attribute
enrichment** on `AWS::ElastiCache::ReplicationGroup`.

ElastiCache ReplicationGroup has no SDK provider, so it always routes through
Cloud Control. Pre-fix, `Fn::GetAtt(<RG>, 'PrimaryEndPoint.Address')` fell
through the intrinsic resolver's `constructAttribute` to the physicalId (the
replication-group id) instead of the real Redis hostname — so a security-group
rule or client connection string built from the endpoint pointed at garbage.

The fix adds an `AWS::ElastiCache::ReplicationGroup` case to
`enrichResourceAttributes` (in `src/provisioning/cloud-control-provider.ts`)
that calls `DescribeReplicationGroups` and populates the flat-key endpoint
attributes with the CFn casing (`PrimaryEndPoint.Address` / `ReaderEndPoint.*`
/ `ConfigurationEndPoint.*` / `ReadEndPoint.Addresses` list).

## Topology

A `natGateways: 0` VPC + ElastiCache subnet group + SecurityGroup + a
cluster-mode-disabled Redis `CfnReplicationGroup` (single `cache.t3.micro`
node), plus two SSM Parameters whose `Value` is `Fn::GetAtt` against the RG's
`PrimaryEndPoint.Address` / `PrimaryEndPoint.Port`. The group is named, has
transit encryption on, and takes its `AuthToken` from a generated Secrets
Manager secret through a dynamic reference (go-to-k/cdkd#8116). A second,
cluster-mode-enabled group declares `NumNodeGroups` (go-to-k/cdkd#8739).

## What it asserts

1. Deploy succeeds.
2. **(load-bearing)** the SSM Parameter for `PrimaryEndPoint.Address` holds a
   real `*.cache.amazonaws.com` hostname (NOT the RG id), and the port is
   numeric — proving the CC-API enrichment ran.
3. Removing the cluster-mode group's `ReplicasPerNodeGroup`
   (`CDKD_TEST_DROP_CLUSTER_REPLICAS=true`) updates it in place, its shards and
   members kept, as CloudFormation does (go-to-k/cdkd#8739).
   Then removing `ClusterMode` alone (`CDKD_TEST_DROP_CLUSTER_MODE=true`)
   deploys with no shard key in the patch, and the group keeps cluster mode.
   Then removing its `EngineVersion` (`CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION=true`)
   deploys and the group keeps 7.0, as CloudFormation does (go-to-k/cdkd#8743).
   A record seeded with `NumNodeGroups` unsettled (what a failure before
   go-to-k/cdkd#8745 left) then deploys without re-sending it, and heals
   (go-to-k/cdkd#8750).
   A replica is then added to the group outside cdkd: while AWS reports it
   `modifying`, `cdkd drift` lists it as not compared (`incompleteRead`) and
   `--accept` leaves its record as it was; once it is available it is compared
   again (go-to-k/cdkd#9606).
4. A `NumNodeGroups` change is refused before any call as a stateful
   replacement (go-to-k/cdkd#7100).
5. Removing `AuthToken` (`CDKD_TEST_DROP_AUTH_TOKEN=true`) is planned as a
   replacement, as CloudFormation does (go-to-k/cdkd#8116): refused before any
   call without `--force-stateful-recreation`; with it, the named group's
   create-first collides and is refused, as CloudFormation fails the update.
   Both times the group keeps its token.
6. Destroy is clean: state + SSM params + secret + ReplicationGroup all gone,
   0 orphans, and the state prefix's object versions are swept.

Run via `/run-integ elasticache-replicationgroup-getatt`.
