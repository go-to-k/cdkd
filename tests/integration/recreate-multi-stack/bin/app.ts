#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/recreate-multi-stack-stacks.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const producer = new ProducerStack(app, 'CdkdRecreateMultiStackProducer', {
  description: 'cdkd --recreate-via-* in a run of several stacks: the producer (issue #9643)',
  env,
});
new ConsumerStack(app, 'CdkdRecreateMultiStackConsumer', {
  description: 'cdkd --recreate-via-* in a run of several stacks: the consumer (issue #9643)',
  env,
  producerApiId: producer.apiId,
});
