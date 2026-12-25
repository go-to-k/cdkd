#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  ConsumerStack,
  NestedConsumerStack,
  NestedProducerStack,
  ParentFedConsumerStack,
  ParentFedProducerStack,
  ProducerStack,
  RenamedConsumerStack,
  RenamedProducerStack,
} from '../lib/cross-stack-protect-stacks.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
// One pair per import order (CloudFormation export names are unique per region). Pair C's
// producer declares a parameter with no Default, which `cdkd import` cannot bind.
for (const order of ['A', 'B', 'C'] as const) {
  const producer = new ProducerStack(app, `CdkdMigXs${order}Prod`, { env, order });
  new ConsumerStack(app, `CdkdMigXs${order}Cons`, { env, order, queue: producer.queue });
}
// Pair D: the export is declared in the producer's nested stack (#9170).
const nestedProducer = new NestedProducerStack(app, 'CdkdMigXsDProd', { env });
new NestedConsumerStack(app, 'CdkdMigXsDCons', { env }).addDependency(nestedProducer);
// Pair E: the nested export reads a parameter its parent passes; the parent re-exports a nested
// output (#9198).
const parentFedProducer = new ParentFedProducerStack(app, 'CdkdMigXsEProd', { env });
new ParentFedConsumerStack(app, 'CdkdMigXsECons', {
  env,
  innerQueue: parentFedProducer.innerQueue,
}).addDependency(parentFedProducer);
// Pair F: CloudFormation holds the producer under another name than the CDK app gives it (#9199).
const renamedProducer = new RenamedProducerStack(app, 'CdkdMigXsFProd', {
  env,
  ...(app.node.tryGetContext('migxsFCfnName') === 'true' && { stackName: 'CdkdMigXsFProdCfn' }),
});
new RenamedConsumerStack(app, 'CdkdMigXsFCons', { env }).addDependency(renamedProducer);
