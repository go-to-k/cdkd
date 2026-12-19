# Drift: a fresh S3 bucket's baseline

Exercises the drift baseline a deploy captures right after it creates an S3
bucket (Refs #8569). Before the fix, a us-east-1 create's pre-flight
`GetBucketLocation` answered 404 on the read client's kept-alive connection,
and `HeadBucket` on that connection kept answering 404 for the just-created
bucket for the whole retry window, so the record was saved with no
`observedProperties` and `cdkd drift` reported versioning and a website
enabled out of band as no drift.

- Stack `CdkdDriftS3FreshBucketBaselineExample` (always us-east-1): one bare
  `AWS::S3::Bucket` (L1, no properties, cdkd-generated name).

`verify.sh` deploys the stack and requires the bucket's record to hold an
observed baseline and no `observedCaptureMissed` marker, and a clean
`cdkd drift --json` with nothing reported as not compared. It then enables
versioning and a static website on the bucket out of band, and requires
`cdkd drift --json` to report the bucket drifted (exit 1) with both
`VersioningConfiguration` and `WebsiteConfiguration` among the changed paths.
It destroys the stack and checks that the bucket and the state are gone.

Then (Refs #8575) it deploys `CdkdDriftS3NoRollbackBaseline` with
`--no-rollback`: a bare bucket and a `KeptQueue` declaring
`VisibilityTimeout: 60`, then an `AWS::SQS::Queue` SQS refuses
(`MessageRetentionPeriod: 1`, below its 60-second floor) that depends on both.
The deploy must fail at the queue with the bucket created. The bucket's record
must hold no `observedProperties` and carry `observedCaptureMissed`, since the
failed deploy never drained its capture. With versioning enabled out of band,
`cdkd drift --json` must exit 2 and report the bucket as not compared with
cause `captureMissed`, not clean.

Then (Refs #8661) it sets `KeptQueue`'s `VisibilityTimeout` to 61 out of band
and redeploys with `CDKD_TEST_FIXED=true`, which drops the refused queue: the
bucket and `KeptQueue` are unchanged, so the deploy refreshes their missing
baselines at its start. `KeptQueue`'s baseline must hold the recorded 60, not
AWS's 61, and `cdkd drift --json` must exit 1 reporting `KeptQueue`
`VisibilityTimeout`; `cdkd drift --revert --yes` must set it back to 60 and
drift must then be clean. It then destroys that stack and checks that the
bucket, the queue and the state are gone.
