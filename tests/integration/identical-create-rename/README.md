# Identical-create rename

Some AWS create APIs answer a request identical to one already served with the
object that exists, so renaming a construct or removing a list's first entry
leaves two records naming one object while the old record is deleted
([#9709](https://github.com/go-to-k/cdkd/issues/9709)). Others add a member to a
shared object, and re-indexing a list swaps members between records that are
updated side by side ([#9710](https://github.com/go-to-k/cdkd/issues/9710)).

| Types | Moved by |
| --- | --- |
| `EC2::Route`, `EC2::NetworkAclEntry` | a rename and a re-indexed list |
| `EC2::SubnetRouteTableAssociation`, `Glue::Job`, `Glue::Trigger`, `Logs::Delivery` | a rename |
| `EC2::SecurityGroupIngress`, `IAM::UserToGroupAddition`, `SQS::QueuePolicy`, `SNS::TopicPolicy` | a re-indexed list |

Two `Logs::SubscriptionFilter`s on one log group are created together
([#9711](https://github.com/go-to-k/cdkd/issues/9711)).

## What it verifies

After every phase AWS holds exactly what the template declares.

1. Deploy the lists `a b c`.
2. Rename every construct of the first two rows.
3. Rename them back beside a queue whose create fails: the rollback deletes the
   new records, not the objects the old ones name.
4. Remove the first entry (`b c`).
5. Add one before the others (`d b c`).
6. Reorder (`c b d`).
7. A route made by hand is refused and stays, as with CloudFormation.
8. Destroy: nothing is left.

## Run

```bash
STATE_BUCKET=cdkd-state-<account> AWS_REGION=us-east-1 ./verify.sh
```

IAM names are account-global, so run it in one region at a time.
