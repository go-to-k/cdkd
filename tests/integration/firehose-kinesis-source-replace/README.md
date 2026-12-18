# firehose-kinesis-source-replace

A Firehose delivery stream reading a named Kinesis stream (go-to-k/cdkd#8603).

`KinesisStreamSourceConfiguration` is create-only, and write-only in the live
CloudFormation schema. It holds the stream as a member
(`{ KinesisStreamARN: { Fn::GetAtt }, RoleARN: ... }`), not as a bare
reference, so before the fix a stream replacement left the delivery stream
updated in place: it kept reading the old stream while the state recorded the
new one, and `cdkd drift` reported no drift.

## What it verifies

1. **Phase 1 (deploy)**: the delivery stream reads `cdkd-integ-fh-source-a`.
2. **Phase 2 (diff, `CDKD_TEST_UPDATE=true`)**: renaming the stream marks the
   delivery stream's `KinesisStreamSourceConfiguration` as a possible
   replacement, and `cdkd diff --fail-on destructive` exits 1.
3. **Phase 3 (deploy, `CDKD_TEST_UPDATE=true`)**: the deploy replaces the
   delivery stream through `KinesisStreamSourceConfiguration`; the live
   delivery stream reads `cdkd-integ-fh-source-b`, the state record agrees,
   the old delivery stream is gone, and `cdkd drift` is clean.
4. **Phase 4 (destroy)**: the delivery stream, both streams and the state file
   are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
