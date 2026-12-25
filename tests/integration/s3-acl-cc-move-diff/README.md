# s3-acl-cc-move-diff

A resource kept on Cloud Control diffs clean when nothing changed (go-to-k/cdkd#9300).

The bucket is deployed on the SDK provider with a filterless lifecycle rule. The
update adds `accessControl`, which the SDK provider does not write, so the bucket
moves to Cloud Control in place. Before the fix, `cdkd diff` then compared the S3
provider's normalized lifecycle rules (an added `Filter: {"Prefix": ""}`) against
the record Cloud Control wrote as declared, and reported `LifecycleConfiguration`
as changed on every run.

`verify.sh` deploys, runs a no-op `cdkd diff --fail`, applies the update and
asserts the bucket kept its physical id, moved to `cc-api`, carries the
LogDelivery ACL grant and its lifecycle rule, runs a no-op `cdkd diff --fail`
again, then destroys and asserts the bucket and the state are gone.
