# import-migrate-cross-stack-protect

`cdkd import --migrate-from-cloudformation` of a producer/consumer pair
([#9138](https://github.com/go-to-k/cdkd/issues/9138)), in both orders, and
of a producer whose export lives in a nested stack
([#9170](https://github.com/go-to-k/cdkd/issues/9170),
[#9198](https://github.com/go-to-k/cdkd/issues/9198)), and of a producer
migrated under another name than CloudFormation's
([#9199](https://github.com/go-to-k/cdkd/issues/9199)).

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
- Pair E, `CdkdMigXsEProd` / `CdkdMigXsECons`: the nested stack exports
  `CdkdMigXsEParentQueueUrl`, the URL of the parent's queue
  (`cdkd-integ-migxs-e-<region>`) passed to it as a parameter; the consumer
  also references the nested queue (`cdkd-integ-migxs-e-inner-<region>`),
  which CDK exports from the parent through `Fn::GetAtt [<nested>,
  Outputs.<key>]`. Two SSM parameters, `/cdkd-integ/migxs/e/queue-url` and
  `/cdkd-integ/migxs/e/inner-queue-url`.
- Pair F, `CdkdMigXsFProd` / `CdkdMigXsFCons`: `cdk deploy` runs with
  `-c migxsFCfnName=true`, so CloudFormation holds the producer as
  `CdkdMigXsFProdCfn`; cdkd migrates it as `CdkdMigXsFProd`.

## Flow

1. `cdk deploy` all twelve stacks.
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
6. Pair E, consumer first: the nested record carries its export with the
   parent queue's URL, and the parent's record the re-export with the nested
   queue's URL. Pair D's nested record carries its export too.
7. Pair F, consumer first (its read names `CdkdMigXsFProdCfn`): the migration
   as `CdkdMigXsFProd` warns, naming the consumer and its `cdkd deploy`.
8. For each pair but C: `cdkd deploy -e <consumer>` succeeds (for F, after
   which its read names `CdkdMigXsFProd`);
   `cdkd state destroy <producer>` and `cdkd destroy -e <producer>` exit 2
   with `StackHasActiveImportsError`, and the queue still exists.
9. Destroy everything, consumers first, and gone-probe every resource.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
