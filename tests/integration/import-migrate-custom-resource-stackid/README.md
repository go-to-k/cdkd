# import-migrate-custom-resource-stackid

`cdkd import` (plain, and `--migrate-from-cloudformation`) over a stack whose
custom resource keys what it writes on the request `StackId` (issues
[#7411](https://github.com/go-to-k/cdkd/issues/7411) and
[#7478](https://github.com/go-to-k/cdkd/issues/7478)).

CDK's `Custom::S3BucketNotifications` on an imported bucket tags each
configuration `<StackId>-<hash>` and, on Delete, removes only the
configurations under its own `<StackId>-` prefix. A migrated record used to
carry no `customResourceStackId`, so cdkd sent its legacy
`stack/cdkd-<logicalId>/cdkd` value and `cdkd destroy` left the
CloudFormation-era configuration on the bucket. The record now carries the
CloudFormation stack's `StackId`, whether the import migrates the stack or
adopts its resources while it stays live.

## Configuration

- Two S3 buckets created by `verify.sh` OUTSIDE the stack
  (`cdkd-integ-crsid-{u,d}-<account>-<region>`), passed to the app as
  `CDKD_INTEG_CRSID_BUCKET_U` / `CDKD_INTEG_CRSID_BUCKET_D`.
- An SQS queue (fixed name `cdkd-integ-crsid-<region>`) and its queue policy.
- `Bucket.fromBucketName(...).addEventNotification(...)` on each bucket: two
  `Custom::S3BucketNotifications` sharing CDK's handler function. Bucket U's
  prefix filter is `v1/`, or `v2/` with `CDKD_TEST_UPDATE=true`.

## Flow

1. Create the buckets; `cdk deploy`. Each bucket holds one queue configuration
   under the CloudFormation StackId's prefix.
2. Plain `cdkd import --yes` while the CloudFormation stack is live: both
   custom resources record `customResourceStackId` = the CloudFormation
   StackId. `cdkd state orphan` then drops that record (AWS untouched), so
   CloudFormation alone owns the resources again.
3. `cdkd import --migrate-from-cloudformation --yes`: both custom resources
   record `customResourceStackId` = the CloudFormation StackId; the buckets are
   untouched.
4. `cdkd deploy` with `CDKD_TEST_UPDATE=true`: bucket U holds exactly one
   configuration, the `v2/` one, under the CloudFormation StackId's prefix.
5. `cdkd destroy --force`: neither bucket holds a queue configuration; the
   queue, handler function and role, and the state file are gone.
6. Delete the buckets.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
