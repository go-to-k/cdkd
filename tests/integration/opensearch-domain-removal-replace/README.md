# opensearch-domain-removal-replace

Removing `NodeToNodeEncryptionOptions` from an OpenSearch domain replaces it,
as CloudFormation does ([#8709](https://github.com/go-to-k/cdkd/issues/8709)).

Before the fix cdkd planned the removal in place, Cloud Control refused it
(`NotUpdatable`), and every later deploy failed the same way. `verify.sh`
deploys an unnamed domain with node-to-node encryption on, asserts the removal
is refused as a stateful replacement without `--force-stateful-recreation`,
replaces it with the flag (a new domain with node-to-node encryption off, the
old one deleted), destroys, and checks 0 orphans.

NOTE: OpenSearch domain create + delete are SLOW (~15-20 min each); the
replacement creates a second domain.

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
