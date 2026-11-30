# import-migrate-removed-resource

`cdkd import --migrate-from-cloudformation` over a stack whose CDK code
removed resources after its last `cdk deploy`
([#7402](https://github.com/go-to-k/cdkd/issues/7402)).

The CloudFormation stack still holds such a resource, and the next
`cdk deploy` would have deleted it. The migration used to give it the Retain
policy, write no state record for it, and delete the stack, leaving it in AWS
managed by neither tool. It now adopts it with its deployed definition, so the
next `cdkd deploy` deletes it, or keeps it in AWS when its deployed
`DeletionPolicy` retains it.

## Configuration

- Kept in both versions: an SNS topic and an SQS queue (fixed names
  `cdkd-integ-mig-removed-kept-<region>`).
- Removed by `CDKD_TEST_UPDATE=true`: an SNS topic
  (`cdkd-integ-mig-removed-plain-<region>`), an `SqsSubscription` of the kept
  queue to the kept topic (a subscription and the queue policy it
  `DependsOn`), and an SQS queue with `RemovalPolicy.RETAIN`
  (`cdkd-integ-mig-removed-retained-<region>`).

- A nested stack (row `Inner`) keeping one topic
  (`cdkd-integ-mig-removed-inner-kept-<region>`) and losing another
  (`cdkd-integ-mig-removed-inner-plain-<region>`): the child's removed topic
  must record the DeletionPolicy CloudFormation held before cdkd's Retain
  update (none), so the next deploy deletes it.

## Flow

1. `cdk deploy` without `CDKD_TEST_UPDATE` (all six resources).
2. `cdkd import --migrate-from-cloudformation --yes` with
   `CDKD_TEST_UPDATE=true`. State must hold all six, the removed queue with
   `deletionPolicy: Retain`, the subscription depending on the queue policy,
   and the plan must mark the four as removed; the nested state must hold the
   removed nested topic with no DeletionPolicy.
3. `cdkd diff --json` shows exactly four removals: the topic, the
   subscription and the queue policy `WILL_DESTROY`, the queue `WILL_ORPHAN`.
4. `cdkd deploy`: the topic, subscription, queue policy and nested topic are
   gone from AWS,
   the retained queue still exists, and state holds only the kept two; the
   next diff is clean.
5. The retained queue is deleted by API, then `cdkd destroy --force`; every
   resource, the state file and the CloudFormation stack are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
