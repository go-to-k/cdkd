# redshift-cluster-getatt

Failure-seeking integration test for cdkd's **Cloud Control API attribute
enrichment** on `AWS::Redshift::Cluster`.

Redshift Cluster has no SDK provider → always CC-routed. Pre-fix,
`Fn::GetAtt(<Cluster>, 'Endpoint.Address')` / `Endpoint.Port` fell through the
intrinsic resolver's `constructAttribute` to the physicalId (the cluster id)
instead of the real `*.redshift.amazonaws.com` endpoint — so a JDBC/ODBC
connection string built from it pointed at garbage.

The fix adds an `AWS::Redshift::Cluster` case to `enrichResourceAttributes`
(in `src/provisioning/cloud-control/enrich.ts`) that calls `DescribeClusters`
and populates the flat-key `Endpoint.Address` / `Endpoint.Port` attributes.

## Topology

A `natGateways: 0` VPC + Redshift `CfnClusterSubnetGroup` + SecurityGroup + a
S3 bucket for audit logs + a
single-node `ra3.large` `CfnCluster` (AWS-managed master password — no literal
secret committed; cross-region snapshot copy declared to `us-west-2`), plus two SSM Parameters whose `Value` is `Fn::GetAtt`
against the cluster's `Endpoint.Address` / `Endpoint.Port`.

## What it asserts

1. Deploy succeeds.
2. **(load-bearing)** the SSM Parameter for `Endpoint.Address` holds a real
   `*.redshift.amazonaws.com` hostname (NOT the cluster id), and the port is
   numeric — proving the CC-API enrichment ran.
3. **(load-bearing, go-to-k/cdkd#8579)** a redeploy with `CDKD_TEST_UPDATE=true`
   changes `SnapshotCopyRetentionPeriod` 1 -> 2 and succeeds, leaving
   cross-region snapshot copy enabled to the declared region with retention 2
   and audit logging off, as CloudFormation's update does. The create leaves the
   copy off under both engines. The declared `SnapshotCopyGrantName` (a grant
   `verify.sh` creates in the copy region) is in effect and manual copies never
   expire (go-to-k/cdkd#9007).
4. **(load-bearing, go-to-k/cdkd#8800)** phase 3 declares audit logging to the
   fixture's log bucket, named once per run (`CDKD_TEST_PHASE=3`), phase 4 removes
   `LoggingProperties`, and phase 5 changes only `Tags`: logging stays off. Cloud
   Control's read model still names the bucket after the removal, and pre-fix the
   Tags-only update turned logging back on; CloudFormation leaves it off.
5. **(load-bearing, go-to-k/cdkd#8807)** phase 6 declares a maintenance window;
   an out-of-band change to it is undone by `cdkd drift --revert --yes`. The
   window must be restored and logging must stay off: the revert's read-back bag
   used to carry the read model's kept `LoggingProperties`, and the handler
   turned logging back on. The revert now asks `DescribeLoggingStatus` and,
   with logging off, sends the key removed
   (`src/cli/commands/drift/revert-off-feature-settings.ts`).
6. **(load-bearing, go-to-k/cdkd#9007)** with the copy restarted out of band
   without its grant, phase 7 (a tag change) warns that the grant is not in
   effect; phase 8 removes `DestinationRegion` and phase 9 adds it back, which
   applies the grant.
7. Destroy is clean: state + SSM params + log bucket + cluster all gone, 0 orphans.
   Automated snapshot copies in the destination region expire on their own.

Run via `/run-integ redshift-cluster-getatt`.
