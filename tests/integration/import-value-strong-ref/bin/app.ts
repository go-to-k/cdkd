#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ProducerStack } from '../lib/producer-stack.ts';
import { ConsumerStack } from '../lib/consumer-stack.ts';
import { FailedConsumerStack } from '../lib/failed-consumer-stack.ts';

const app = new cdk.App();

const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';

const producer = new ProducerStack(app, 'CdkdImportValueProducer', {
  description: 'Producer stack for Issue #343 integ test — exports BucketArn',
  env: { region },
});

const consumer = new ConsumerStack(app, 'CdkdImportValueConsumer', {
  description: 'Consumer stack for Issue #343 integ test — imports BucketArn',
  env: { region },
});

// Fn.importValue adds no stack dependency; without this `deploy --all` can deploy both in
// parallel.
consumer.addDependency(producer);

if (process.env.CDKD_INTEG_FAILED_CONSUMER === '1') {
  new FailedConsumerStack(app, 'CdkdImportValueFailedConsumer', {
    description: 'Consumer whose first deploy fails and rolls back',
    env: { region },
    refusedBy: 'sqs',
  });
  new FailedConsumerStack(app, 'CdkdImportValueUnsentConsumer', {
    description: 'Consumer whose first deploy cdkd refuses before it sends the queue',
    env: { region },
    refusedBy: 'cdkd',
  });
}
