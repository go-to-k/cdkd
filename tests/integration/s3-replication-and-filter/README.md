# s3-replication-and-filter

cdkd S3 replication combined-`And`-filter integration test.

An `AWS::S3::Bucket` whose `ReplicationConfiguration` rule uses a **combined
filter** — a prefix **AND** a tag. CloudFormation / CDK express this only via the
`Filter.And` operator:

```
Filter: { And: { Prefix: 'logs/', TagFilters: [{ Key: 'replicate', Value: 'yes' }] } }
```

cdkd's S3 provider previously read only top-level `Filter.Prefix` /
`Filter.TagFilter` and **never** `Filter.And`, so a combined filter silently
collapsed to an empty `Filter: {}` and replicated **every** object instead of the
prefix+tag subset — a silent scope-broadening divergence (the same class as the
lifecycle V1/V2 bug). Regression coverage for the bug found by the 2026-06-29
bug-hunt sweep.

## What it covers

- `AWS::S3::Bucket`
- `AWS::IAM::Role`
- `AWS::KMS::Key` (issue #1523 — the replica-side SSE-KMS key)

## Phases

Each run gives its stack and four buckets a fresh UUID. The script stops
before installing cleanup traps if any bucket or stack state already exists.
It leaves resources from earlier runs alone.

1. **Deploy** two versioned source buckets, a versioned destination, a log
   bucket and a replication role. The legacy source starts with an enabled rule
   that declares only a destination and status. Verify S3 returns an empty
   `Prefix` and no `Filter` (issue #9937). The other source rule uses `Filter.And { Prefix: 'logs/', TagFilters:
   [replicate=yes] }`. Assert `GetBucketReplication` returns the rule with
   `Filter.And.Prefix='logs/'` **and** `Filter.And.Tags` carrying `replicate=yes`
   (NOT an empty filter / replicate-all), plus the five issue #1495 read-backs
   (`TargetObjectKeyFormat`, `Destination.ReplicationTime` + `Metrics`,
   `SourceSelectionCriteria.ReplicaModifications`,
   `TransitionDefaultMinimumObjectSize`), plus the two SSE-KMS members issue
   #1523 added (`Destination.EncryptionConfiguration.ReplicaKmsKeyID` and its
   AWS-required partner `SourceSelectionCriteria.SseKmsEncryptedObjects`),
   plus a `cdkd drift` clean assertion
   (issue #1530) — the READ side of those blocks must reassemble what AWS
   returns without phantom drift, and the source bucket must be reported
   **checked + clean** by name (exit 0 alone would also pass on a
   skipped/unsupported resource).
2. **Re-deploy** with `CDKD_TEST_UPDATE=true` — changes the `And` prefix
   `logs/` → `data/` (tag unchanged). Assert the new prefix reached AWS via an
   in-place `PutBucketReplication` and the tag filter is still present. Read the
   exact version of an untagged marker object written outside both prefixes
   before the update, then purge all versions of that unique key. Check `cdkd drift` is clean
   again on the updated state (issue #1530). The same phase empties
   `TargetObjectKeyFormat.PartitionedPrefix` to `{}` and asserts the block
   still reaches AWS (issue #7774). The legacy rule now has status `Disabled`,
   ID `test-rule` and prefix `archive/`.
2a. **Remove** only the legacy prefix with `CDKD_TEST_REMOVAL=true` alongside
   `CDKD_TEST_UPDATE=true`. Check that S3 returns an empty `Prefix`, no
   `Filter` and the same destination, status and ID. Both sources must be
   checked and clean in `cdkd drift` after each deploy. The removal deploy
   uses `--no-capture-observed-state` so drift compares the legacy rule against
   the template that omitted the prefix.
2b. **Re-deploy** with `CDKD_TEST_BLOCKED_EMPTY=true` too — the log bucket
   declares `BlockedEncryptionTypes: {}`, which CloudFormation refuses. Assert
   the deploy exits non-zero with cdkd's refusal (issue #7775).
2c. **Revert** a status change on the second source. Deploy a disabled V2
   rule with `Filter: {}`. Verify S3 returns the empty filter and the saved
   snapshot omits it. Enable the rule directly in S3 and check that drift names
   the replication configuration. Run `cdkd drift --revert` and check the full
   S3 configuration matches the original and drift is clean.
3. **Destroy** — assert all buckets are gone, the replica KMS key is
   `PendingDeletion` (a KMS key cannot be deleted synchronously, so that IS the
   terminal state of a deleted key — not an orphan), and the cdkd state file is
   removed.

`Destination.AccessControlTranslation.Owner` stays unit-test-only and is not a
follow-up: `Owner: Destination` is an ownership **override** that only means
anything when the destination bucket is in a different account, so a
same-account fixture could not assert anything real however it were written.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> AWS_REGION=us-east-1 bash verify.sh
```
