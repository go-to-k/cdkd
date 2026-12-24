# rollback-observed-baseline-refresh

Integration test for [#6526](https://github.com/go-to-k/cdkd/issues/6526): when a
failed deploy's automatic rollback restores an UPDATED resource in place, the
restored state record's drift baseline (`observedProperties`) is re-read from
AWS, as an ordinary update re-captures it; and for
[#7129](https://github.com/go-to-k/cdkd/issues/7129): a resource a rollback
RE-CREATES (a reversed replacement) gets a fresh baseline too, from the
automatic rollback and from `cdkd rollback`; and for
[#8963](https://github.com/go-to-k/cdkd/issues/8963): a property changed outside
cdkd that the rollback did not send keeps its earlier value in the baseline, so
`cdkd drift` still reports it; and for
[#8969](https://github.com/go-to-k/cdkd/issues/8969): so does a policy attached
outside cdkd to a role after a successful deploy of another of its properties;
and for [#8986](https://github.com/go-to-k/cdkd/issues/8986): so do changes made
outside cdkd before a failed `--no-rollback` deploy, after the next successful one;
and for [#9001](https://github.com/go-to-k/cdkd/issues/9001): so do they when the
deploy's process was killed and left no rollback journal; and for
[#9184](https://github.com/go-to-k/cdkd/issues/9184): on a function with a `NoEcho`
value, an accepted outside value the rollback reset is gone from the baseline.

## Fixture

`CdkdRollbackObservedBaseline` (`lib/rollback-observed-baseline-stack.ts`):

- v1 (default): an `s3.Bucket` named `cdkd-rb-baseline-<account>-<region>` with
  one lifecycle rule declared without an `id`
  (`lifecycleRules: [{ expiration: Duration.days(30), prefix: 'tmp/' }]`). S3
  generates the rule `ID` on every `PutBucketLifecycleConfiguration`. Also a
  PUBLIC hosted zone `cdkd-rb-baseline-<account>-<region>.internal` (a fake domain,
  never delegated: a private zone would need a VPC, and the records only have
  to exist) and a CNAME `www` with a 300 s TTL, which CDK synthesizes as the
  string `"300"`. Also a log group `/cdkd/CdkdRollbackObservedBaseline` with a
  retention of 7 days and a tag, and a role `cdkd-rb-baseline-<region>` that
  declares no managed policy. Also a `TableV2` that declares only its key and a
  write limit.
- v2 (`ROLLBACK_BASELINE_FAIL=true`): the rule is removed, and an
  `AWS::SQS::Queue` with `MessageRetentionPeriod: 10` (valid range
  `[60, 1209600]`) is added with a dependency on the bucket, so the bucket
  update completes before the queue's create fails. The CNAME is renamed to
  `www2` (TTL 60), a replacement the Route 53 provider runs delete-first, and
  the queue depends on it too, so the rollback re-creates `www`.
  Only the log group's tag changes.
- `ROLLBACK_BASELINE_ROLE_V2=true`: v1 with another role description and a higher
  write limit on the table.
- `ROLLBACK_BASELINE_KILL=true`: the rule is removed, the role has the other
  description, and an `AWS::CloudFormation::WaitCondition` that depends on both
  waits for a signal nothing sends, so the deploy can be killed after it saved
  both.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1. Assert the live rule has a generated id and the state baseline
   records it; `cdkd drift` is clean.
2. Deploy v2 and assert it fails. Assert the rollback put the rule back with a
   NEW generated id (the premise; an unchanged id fails the run), no queue
   record or queue is left, and the restored record's baseline holds the new
   id.
   Assert the rollback reversed the record's replacement (the premise), the
   zone holds `www` only, and the re-created record's baseline `TTL` is the
   number 300 (before #7129 it had no baseline).
3. `cdkd drift` must exit 0. Before the fix it reported
   `LifecycleConfiguration.Rules` on the rule `Id` (#6526), or `TTL: 300 ->
   300` on the record (#7129).
4. Deploy v2 again under `--no-rollback` (assert it fails and `www2` is live),
   set the log group's retention to 30 days with the AWS CLI and record it with
   `cdkd drift --accept`, run `cdkd rollback --force`, and repeat the record
   assertions and the clean `cdkd drift`. Assert the baseline keeps 30, then put
   7 back and accept it.
5. Set the log group's retention to 30 days with the AWS CLI, then deploy v2
   (assert it fails). Assert the rollback restored the tag and left the
   retention at 30, `cdkd drift` exits 1 naming `RetentionInDays` (before #8963
   it was clean), `cdkd drift --revert --yes` sets 7 again, and drift is clean.
6. Attach `AWSDenyAll` to the role and turn on the table's deletion protection
   with the AWS CLI, then deploy the role's new description and the table's new
   write limit (it succeeds). Assert `cdkd drift` exits 1 naming the policy
   (before #8969 it was clean) and the protection (before #9063 it was not
   named), `cdkd drift --revert --yes` undoes both, and drift is clean.
7. Attach the policy again and delete the bucket's public access block, then
   deploy v2 under `--no-rollback` (assert it fails, having updated both, and
   leaves both records without a baseline) and v1 (it succeeds, updating the
   bucket but not the role). Assert `cdkd drift` exits 1 naming both changes
   (before #8986 it was clean), `cdkd drift --revert --yes` undoes them, and
   drift is clean.
8. Make the same two changes again, start the `ROLLBACK_BASELINE_KILL` deploy,
   and `kill -KILL` it once state records both updates without a baseline.
   Assert there is no rollback journal, release the lock with
   `cdkd force-unlock`, and deploy `ROLLBACK_BASELINE_ROLE_V2` (it updates the
   bucket but not the role). Assert `cdkd drift` exits 1 naming both changes
   (before #9001 only the role's), `cdkd drift --revert --yes` undoes them, and
   drift is clean.
9. `cdkd destroy --force`; assert the bucket, the hosted zone, the log group, the
   role and state are gone, then sweep the state prefix's object versions.

Run it via `/run-integ rollback-observed-baseline-refresh`.
