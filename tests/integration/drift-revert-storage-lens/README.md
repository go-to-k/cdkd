# Drift revert of an S3 Storage Lens configuration

Exercises `cdkd drift --revert` on a resource whose Cloud Control read model
holds an empty member the template never declares (Refs #8190). The revert
sends the recorded read model back, and before the fix it carried
`Include.Regions: []` inside the reverted `StorageLensConfiguration`, which
S3 Control refuses with a 400, so every revert failed.

- Stack `CdkdDriftRevertStorageLensExample`: a versioned S3 bucket and one
  Cloud Control-routed `AWS::S3::StorageLens` (id `cdkd-integ-sl-<run id>`,
  enabled, account-level bucket metrics, `Include.Buckets` naming the bucket).

`verify.sh` deploys the stack, requires the lens to be Cloud Control-routed
and its recorded read model to hold `Include.Regions: []` (the arm's premise),
and requires a clean `cdkd drift --json`. It then disables the configuration
out of band with `aws s3control put-storage-lens-configuration`: `cdkd drift`
must report the lens, `cdkd drift --revert --yes` must exit 0, the live
configuration must be enabled again, and the next read must be clean. It then
destroys the stack and checks that the configuration, the bucket and the state
are gone.
