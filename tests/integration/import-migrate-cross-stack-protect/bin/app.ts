#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/cross-stack-protect-stacks.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
// One pair per import order (CloudFormation export names are unique per region). Pair C's
// producer declares a parameter with no Default, which `cdkd import` cannot bind.
for (const order of ['A', 'B', 'C'] as const) {
  const producer = new ProducerStack(app, `CdkdMigXs${order}Prod`, { env, order });
  new ConsumerStack(app, `CdkdMigXs${order}Cons`, { env, order, queue: producer.queue });
}
