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
