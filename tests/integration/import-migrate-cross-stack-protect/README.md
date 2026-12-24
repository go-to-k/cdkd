# import-migrate-cross-stack-protect

`cdkd import --migrate-from-cloudformation` of a producer/consumer pair
([#9138](https://github.com/go-to-k/cdkd/issues/9138)), in both orders.

The producer exports a queue URL; the consumer's SSM parameter reads it
through `Fn::ImportValue`. After the migration, destroying the producer alone
must be refused while the consumer imports the export, as CloudFormation
refuses it and as cdkd refuses it for a pair it deployed itself.

## Configuration

- Two pairs, `CdkdMigXsAProd` / `CdkdMigXsACons` and `CdkdMigXsBProd` /
  `CdkdMigXsBCons`: an SQS queue (`cdkd-integ-migxs-<a|b>-<region>`) and an
  SSM parameter (`/cdkd-integ/migxs/<a|b>/queue-url`).

## Flow

1. `cdk deploy` all four stacks.
2. Order A: import the consumer first (its read resolves through the
   CloudFormation fallback and is recorded under the producer's name), then
   the producer (its record carries the export).
3. Order B: import the producer first (CloudFormation keeps its stack while
   the export is in use; cdkd state is written), then the consumer, then
   delete the producer's CloudFormation stack.
4. For each pair: `cdkd deploy -e <consumer>` succeeds; `cdkd state destroy
   <producer>` and `cdkd destroy -e <producer>` exit 2 with
   `StackHasActiveImportsError`, and the queue still exists.
5. Destroy everything, consumers first, and gone-probe every resource.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
