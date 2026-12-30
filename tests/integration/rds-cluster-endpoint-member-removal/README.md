# rds-cluster-endpoint-member-removal

Removing `StaticMembers` or `ExcludedMembers` from an
`AWS::RDS::DBClusterEndpoint` is a replacement, as under CloudFormation
([#8875](https://github.com/go-to-k/cdkd/issues/8875)). The endpoint identifier
is required, so CloudFormation refuses the replacement while it stays the same
("a custom-named resource requires replacing"), and cdkd's create of the new endpoint fails on the taken
identifier, leaving the old endpoint in place.

`verify.sh` deploys an endpoint with `StaticMembers`, asserts its removal is
refused naming `DBClusterEndpointIdentifier`, swaps the list for
`ExcludedMembers` in place, asserts the same refusal for that list, replaces
the endpoint under a new identifier, destroys, and checks 0 orphans.

Before the swap it edits the cluster (security group, backup retention,
deletion protection) and the member's promotion tier by hand, asserts
`cdkd drift` reports the first three on the cluster alone and the tier on the
instance, and asserts `--revert` restores both and ends clean
([#9605](https://github.com/go-to-k/cdkd/issues/9605)).

About 30 minutes, most of it the Aurora instance create and delete.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
