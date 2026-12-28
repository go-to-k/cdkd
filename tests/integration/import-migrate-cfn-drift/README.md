# import-migrate-cfn-drift

`cdkd import --migrate-from-cloudformation` over a stack changed out of band
while CloudFormation still managed it
([#8654](https://github.com/go-to-k/cdkd/issues/8654)).

The import records the properties CloudFormation last deployed
([#6840](https://github.com/go-to-k/cdkd/issues/6840)), so, as in
CloudFormation, the next deploy leaves an out-of-band value alone. Its drift
baseline used to be AWS's own read, so `cdkd drift` compared AWS with itself
and never reported a change CloudFormation's drift detection did. The baseline
now takes the deployed value wherever AWS differs, so `cdkd drift` reports it
and `--revert` restores it.

## Configuration

- An SQS queue (`VisibilityTimeout` 60), a log group (7-day retention) and a
  managed policy with one narrow statement.
- A nested stack holding a queue (`VisibilityTimeout` 45).
- An HTTP API stage and a log anomaly detector that name the log group by its
  `Arn` ([#9551](https://github.com/go-to-k/cdkd/issues/9551)), a file
  system that declares its backups off
  ([#9554](https://github.com/go-to-k/cdkd/issues/9554)), and a VPN connection
  with tunnel options
  ([#9555](https://github.com/go-to-k/cdkd/issues/9555)). Nothing changes
  them, so any drift on one fails step 4.
- A tagged user pool and a tagged CodeBuild project
  ([#9552](https://github.com/go-to-k/cdkd/issues/9552)); the project's
  `EncryptionKey` must not drift either
  ([#9561](https://github.com/go-to-k/cdkd/issues/9561)).

## Flow

1. `cdk deploy` (the AWS CDK CLI).
2. Out of band: the queue to 61, the retention to 14 days, a new default
   policy version granting `sqs:*` on `*`, the nested queue to 46.
3. `cdkd import --migrate-from-cloudformation --yes`, which names the
   migrated resources that differ.
4. `cdkd drift --json` reports the four differences (root and nested), exit 1.
5. `cdkd diff` reports no change, and `cdkd deploy` leaves AWS as it is
   (CloudFormation parity).
6. `cdkd drift --revert --yes` restores the deployed values, and the next
   `cdkd drift` is clean.
7. `cdkd deploy -c tagged=changed` changes a setting and a tag of the pool and of
   the project; CloudFormation's `aws:` tags stay on both.
8. `cdkd destroy --force`; every resource, the state files and the
   CloudFormation stack are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
