# rds-cluster-az-removal

Removing `AvailabilityZones` from an `AWS::RDS::DBCluster` replaces it, as
CloudFormation does ([#8709](https://github.com/go-to-k/cdkd/issues/8709)
sibling, measured in the #8040 batch 11 run).

Before the fix cdkd planned the removal in place on the Cloud Control route,
which refuses it ("Resource is immutable"). `verify.sh` deploys an unnamed
Aurora PostgreSQL Serverless v2 cluster with no instances and two declared
zones, asserts the removal is refused as a stateful replacement without
`--force-stateful-recreation`, replaces it with the flag (a new cluster id,
the old cluster deleted, no snapshot), destroys, and checks 0 orphans.

About 15-20 minutes, most of it cluster deletion.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
