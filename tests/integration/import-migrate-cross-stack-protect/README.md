# import-migrate-cross-stack-protect

`cdkd import --migrate-from-cloudformation` of a producer/consumer pair
([#9138](https://github.com/go-to-k/cdkd/issues/9138)), in both orders.

The producer exports a queue URL; the consumer's SSM parameter reads it
through `Fn::ImportValue`. After the migration, destroying the producer alone
must be refused while the consumer imports the export, as CloudFormation
refuses it and as cdkd refuses it for a pair it deployed itself.

## Configuration

- Three pairs, `CdkdMigXs<A|B|C>Prod` / `CdkdMigXs<A|B|C>Cons`: an SQS queue
  (`cdkd-integ-migxs-<a|b|c>-<region>`) and an SSM parameter
  (`/cdkd-integ/migxs/<a|b|c>/queue-url`). Pair C's producer also declares a
  parameter with no `Default`, so `cdkd import` cannot resolve its Outputs.

## Flow

1. `cdk deploy` all six stacks.
2. Order A: import the consumer first (its read resolves through the
   CloudFormation fallback and is recorded under the producer's name), then
   the producer (its record carries the export).
3. Order B: import the producer first (CloudFormation keeps its stack while
   the export is in use; cdkd state is written), then the consumer, then
   delete the producer's CloudFormation stack.
4. Pair C, consumer first: the producer's record leaves its export set
   unknown (no `exportNames`) over an empty `outputs` bag.
5. For each pair: `cdkd deploy -e <consumer>` succeeds (pairs A and B);
   `cdkd state destroy <producer>` and `cdkd destroy -e <producer>` exit 2
   with `StackHasActiveImportsError`, and the queue still exists.
6. Destroy everything, consumers first, and gone-probe every resource.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
