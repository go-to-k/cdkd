# removal-delete-failure-kept

Integration test for a resource removed from the template whose delete AWS
refuses (issue [#6969](https://github.com/go-to-k/cdkd/issues/6969)).

CloudFormation deletes a removed resource in its cleanup phase. A refused
delete there is `DELETE_FAILED`, the update stays applied, and the stack ends
`UPDATE_COMPLETE`. cdkd used to fail the deploy and roll the update back. It
now keeps the resource's record and exits `2`, keeps everything the failed
resource depends on, and the next deploy retries the delete.

A removed resource is also deleted only after the deploy succeeded (issue
[#7209](https://github.com/go-to-k/cdkd/issues/7209)): a deploy that fails
after its creates and updates has deleted none, and `cdkd rollback` leaves
them alone.

## What it covers

- `AWS::SQS::Queue` (an update in the same deploy, and a dependency of the removed bucket)
- `AWS::S3::Bucket` (removed while it holds an object)
- `AWS::SQS::Queue` (`Doomed`, removed with nothing depending on it)
- `AWS::SSM::Parameter` (`Probe`, the target of the failing output's `Fn::GetAtt`)

## Phases

1. Deploy `Main` (`VisibilityTimeout` 30), a `Data` bucket that `DependsOn` an `Anchor` queue, a `Doomed` queue and a `Probe` parameter. Put one object in the bucket.
1b. Redeploy with `CDKD_TEST_UPDATE=true CDKD_TEST_OUTPUT_FAIL=true` and `--strict-getatt`: `Main` at 60, `Data`, `Anchor` and `Doomed` removed, and an output that cannot resolve. Assert the deploy fails on that output with `Main` at 60, and `Doomed`, the bucket with its object and `Anchor` still live and recorded under the same physical ids. Then run `cdkd rollback`: `Main` is back at 30, the three are still live and recorded, and the journal is gone.
2. Redeploy with `CDKD_TEST_UPDATE=true`: `Main` at 60, `Data`, `Anchor` and `Doomed` removed. Assert exit code 2, `Main` at 60, `Doomed` deleted, the bucket and `Anchor` still live, and both records kept.
3. Empty the bucket and redeploy the same template. Assert exit code 0, the bucket and `Anchor` deleted, and their records dropped.
4. Destroy. Assert `Main` and the state file are gone.

## Run

```bash
STATE_BUCKET=cdkd-state-<account> AWS_REGION=us-east-1 ./verify.sh
```
