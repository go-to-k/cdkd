# Held-key create rename

A construct renamed gives its resource a new logical id, which is created
before the old one is deleted ([#7372](https://github.com/go-to-k/cdkd/issues/7372)).
For these four types the create lands on what the old record holds, so both
records describe one AWS object, and the delete of either removed it:

| Type | What the create does on a held key |
| --- | --- |
| `AWS::Lambda::EventInvokeConfig` | `PutFunctionEventInvokeConfig` upserts the function's `$LATEST` configuration |
| `AWS::CloudWatch::AnomalyDetector` | `PutAnomalyDetector` upserts the model of the metric descriptor |
| `AWS::IAM::UserToGroupAddition` | `AddUserToGroup` succeeds for a member already in the group |
| `AWS::EC2::SubnetNetworkAclAssociation` | the replace moves the subnet whatever association it is on |

The A and B ids declare different settings (retry count, time zone, network
ACL), so the rollback phase also checks the B settings are put back.

## What it verifies

1. **Deploy (A ids)**: retries 1, time zone `UTC`, the user in the group, the
   subnet on ACL X.
2. **Rename (deploy cleanup)**: `CDKD_TEST_UPDATE=rename` moves every record to
   its B id. The A deletes leave the objects: retries 2, time zone
   `Asia/Tokyo`, the membership, the subnet on ACL Y.
3. **Rename back + a failing create (rollback)**: `CDKD_TEST_UPDATE=back,fail`
   creates the A ids again (overwriting with the A settings) beside a queue
   whose create always fails, after them. The deploy fails and rolls the A
   creates back; the B records' settings are what AWS holds afterwards, and
   `AssocB` records the subnet's live association id, which the rollback's
   replace minted ([#7395](https://github.com/go-to-k/cdkd/issues/7395)).
4. **Switch ACLs under the same logical ID.** `CDKD_TEST_UPDATE=rename,move`
   keeps `AssocB` and moves the subnet from ACL Y to ACL X. The replacement
   must recognize the association restored by rollback and record the new
   live ID ([#8236](https://github.com/go-to-k/cdkd/issues/8236)).
5. **Roll back the same ID.** `CDKD_TEST_UPDATE=rename,fail` switches
   `AssocB` to ACL Y before the dependent queue fails under `--no-rollback`.
   Check the recorded association ID against EC2 on Y, then again on X
   after `cdkd rollback` restores it.
6. **Destroy**: the function, detector, user, group, VPC and state file are
   gone. The subnet has no dependency on the ACLs, so an ACL delete can run
   first: it succeeds only because `AssocB`'s delete moved the subnet off it.

## Run

```bash
STATE_BUCKET=cdkd-state-<account> AWS_REGION=us-east-1 ./verify.sh
```

IAM names are account-global, so run it in one region at a time.
