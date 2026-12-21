# KMS key pending deletion

Exercises a KMS key whose deletion was scheduled outside cdkd (Refs #8786).
Such a key still answers `DescribeKey`, disabled, until KMS deletes it at its
deletion date. CloudFormation treats it as gone: its drift detection reports it
`DELETED` and its delete succeeds. Before the fix, `cdkd drift` reported only
`Enabled: true -> false` (and `--accept` then hid it), and `cdkd destroy`
failed on `KMSInvalidStateException` on every run.

- Stack `CdkdKmsPendingDeletionExample`: three `kms.Key`s (`LiveKey`,
  `RemovedKey`, `DestroyedKey`), each `RemovalPolicy.DESTROY` with a 7-day
  pending window; `DestroyedKey` carries the alias
  `alias/cdkd-integ-kms-pending-deletion`. `CDKD_TEST_REMOVAL=true` drops
  `RemovedKey`.

`verify.sh` deploys the stack and requires a clean `cdkd drift --json`. It
schedules `RemovedKey` and `DestroyedKey` for deletion with the AWS CLI and
requires `cdkd drift` to list both under `deleted`. `cdkd drift --accept` must
refuse them (exit 2) and the next read must still list them. A deploy with
`CDKD_TEST_REMOVAL=true` must succeed and drop `RemovedKey`'s record, and
`cdkd destroy` must succeed over the pending `DestroyedKey`, delete its alias
and remove the state. Every key ends `PendingDeletion`, the terminal state of a deleted key.
