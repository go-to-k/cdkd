# elasticsearch-domain-removal-replace

Removing `NodeToNodeEncryptionOptions`, `EncryptionAtRestOptions` or
`VPCOptions` from an `AWS::Elasticsearch::Domain` replaces it, as
CloudFormation does ([#8875](https://github.com/go-to-k/cdkd/issues/8875)).

Before the fix cdkd planned each removal in place and Cloud Control refused it
(`NotUpdatable`). `verify.sh` deploys an unnamed 7.10 domain with both
encryption settings on, asserts `cdkd diff` shows the removal of either
encryption setting as a replacement (`VPCOptions` has unit tests only), asserts the node-to-node removal is refused as a stateful
replacement without `--force-stateful-recreation`, replaces the domain with the
flag, destroys, and checks 0 orphans.

About 60 minutes: it creates two domains and deletes two, one after the other.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
