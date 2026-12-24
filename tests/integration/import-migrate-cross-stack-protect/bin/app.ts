#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/cross-stack-protect-stacks.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
// Two pairs, one per import order: CloudFormation export names are unique per region.
for (const order of ['A', 'B'] as const) {
  const producer = new ProducerStack(app, `CdkdMigXs${order}Prod`, { env, order });
  new ConsumerStack(app, `CdkdMigXs${order}Cons`, { env, order, queue: producer.queue });
}
