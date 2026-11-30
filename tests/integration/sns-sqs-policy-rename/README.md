# SNS subscription / topic policy / queue policy rename

A construct renamed gives its resource a new logical id, which is created
before the old one is deleted ([#7371](https://github.com/go-to-k/cdkd/issues/7371)).
`Subscribe` hands back the existing subscription, and a queue or topic holds
one policy, so after the create both records name ONE AWS object. The old id's
delete used to unsubscribe it and clear both policies while the deploy reported
success; CloudFormation keeps them.

## What it verifies

1. **Rename (deploy cleanup)**: `CDKD_TEST_UPDATE=rename` moves
   `SubA` / `QPolA` / `TPolA` to `SubB` / `QPolB` / `TPolB`. The subscription
   ARN is unchanged, both policies are present, and a message published to the
   topic reaches the queue.
2. **Rename back + a failing create (rollback)**: `CDKD_TEST_UPDATE=back,fail`
   creates the A ids again beside a queue whose create always fails, after
   them. The deploy fails and rolls the A creates back; the objects the B
   records hold survive, and delivery still works.
3. **A Cloud Control subscription beside an SDK one**
   ([#7394](https://github.com/go-to-k/cdkd/issues/7394)):
   `--recreate-via-cc-api SubB` moves the subscription to the Cloud Control
   route, then the A ids come back: `SubA` is created on the SDK route with the
   same ARN, and the Cloud Control delete of `SubB` leaves it. The
   subscription, both policies and delivery survive.
4. **Destroy**: the topic, queue and state file are gone.

## Run

```bash
STATE_BUCKET=cdkd-state-<account> AWS_REGION=us-east-1 ./verify.sh
```
