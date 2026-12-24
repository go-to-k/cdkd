# import-migrate-cross-stack-protect

`cdkd import --migrate-from-cloudformation` of a producer/consumer pair
([#9138](https://github.com/go-to-k/cdkd/issues/9138)), in both orders, and
of a producer whose export lives in a nested stack
([#9170](https://github.com/go-to-k/cdkd/issues/9170)).

The producer exports a queue URL; the consumer's SSM parameter reads it
through `Fn::ImportValue`. After the migration, destroying the producer alone
must be refused while the consumer imports the export, as CloudFormation
refuses it and as cdkd refuses it for a pair it deployed itself.

## Configuration

- Three pairs, `CdkdMigXs<A|B|C>Prod` / `CdkdMigXs<A|B|C>Cons`: an SQS queue
  (`cdkd-integ-migxs-<a|b|c>-<region>`) and an SSM parameter
  (`/cdkd-integ/migxs/<a|b|c>/queue-url`). Pair C's producer also declares a
  parameter with no `Default`, so `cdkd import` cannot resolve its Outputs.
- Pair D, `CdkdMigXsDProd` / `CdkdMigXsDCons`: the queue
  (`cdkd-integ-migxs-d-<region>`) and its export `CdkdMigXsDQueueUrl` live in
  the producer's nested stack; the consumer reads it with `Fn.importValue`.

## Flow

1. `cdk deploy` all eight stacks.
2. Order A: import the consumer first (its read resolves through the
   CloudFormation fallback and is recorded under the producer's name), then
   the producer (its record carries the export).
3. Order B: import the producer first (CloudFormation keeps its stack while
   the export is in use; cdkd state is written), then the consumer, then
   delete the producer's CloudFormation stack.
4. Pair C, consumer first: the producer's record leaves its export set
   unknown (no `exportNames`) over an empty `outputs` bag.
5. Pair D, consumer first: the consumer's read is recorded under the migrated
   nested stack's record name, `CdkdMigXsDProd~<logicalId>`.
6. For each pair: `cdkd deploy -e <consumer>` succeeds (pairs A and B; pair
   D's nested record carries no outputs yet,
   [#9198](https://github.com/go-to-k/cdkd/issues/9198));
   `cdkd state destroy <producer>` and `cdkd destroy -e <producer>` exit 2
   with `StackHasActiveImportsError`, and the queue still exists.
7. Destroy everything, consumers first, and gone-probe every resource.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
