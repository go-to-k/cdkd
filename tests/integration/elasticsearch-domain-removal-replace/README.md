# elasticsearch-domain-removal-replace

Removing `NodeToNodeEncryptionOptions`, `EncryptionAtRestOptions` or
`VPCOptions` from an `AWS::Elasticsearch::Domain` replaces it
([#8875](https://github.com/go-to-k/cdkd/issues/8875)), and so does setting
`Enabled` of either encryption block from true to false
([#8881](https://github.com/go-to-k/cdkd/issues/8881)), as CloudFormation does.
Switching a setting on stays in place.

Before the fixes cdkd planned each change in place and Cloud Control refused it
(`NotUpdatable`). `verify.sh` deploys an unnamed 7.10 domain with both
encryption settings on and asserts `cdkd diff` shows the removal and the
switch-off of either setting as a replacement (`VPCOptions` has unit tests
only). It asserts the changes are refused as a stateful replacement without
`--force-stateful-recreation`, then replaces the domain once with the flag,
removing one setting and switching the other off. It checks that switching it
back on previews in place, destroys, and checks 0 orphans.

About 50 minutes: it creates two domains and deletes two, one after the other.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
