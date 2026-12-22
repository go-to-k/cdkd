# rds-cluster-endpoint-member-removal

Removing `StaticMembers` or `ExcludedMembers` from an
`AWS::RDS::DBClusterEndpoint` is a replacement, as under CloudFormation
([#8875](https://github.com/go-to-k/cdkd/issues/8875)). The endpoint identifier
is required, so CloudFormation refuses the replacement while it stays the same
("a custom-named resource requires replacing"), and cdkd refuses it at the plan.

`verify.sh` deploys an endpoint with `StaticMembers`, swaps the list for
`ExcludedMembers` in place, asserts the removal of both is refused naming
`DBClusterEndpointIdentifier`, replaces the endpoint under a new identifier,
destroys, and checks 0 orphans.

About 25 minutes, most of it the Aurora instance create and delete.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
