#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ProducerStack } from '../lib/producer-stack.ts';
import { ConsumerStack } from '../lib/consumer-stack.ts';

const app = new cdk.App();

const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';

const withConsumer = process.env.CDKD_TEST_WITH_CONSUMER === 'true';

const producer = new ProducerStack(app, 'CdkdOutputsOnlyProducer', {
  description: 'Producer stack for Issue #875 integ test — exports BucketArn only with consumer',
  exportArn: withConsumer,
  env: { region },
});

if (withConsumer) {
  const consumer = new ConsumerStack(app, 'CdkdOutputsOnlyConsumer', {
    description: 'Consumer stack for Issue #875 integ test — imports BucketArn',
    env: { region },
  });

  // `Fn.importValue` creates no stack dependency; add it so `deploy --all` orders producer first.
  consumer.addDependency(producer);
}
