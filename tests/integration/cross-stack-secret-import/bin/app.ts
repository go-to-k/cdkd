#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ChainConsumerStack } from '../lib/chain-consumer-stack.ts';
import { ConsumerStack } from '../lib/consumer-stack.ts';
import { ProducerStack } from '../lib/producer-stack.ts';
import { Consumer7097Stack, Producer7097Stack } from '../lib/legacy-row-7097-stacks.ts';

const app = new cdk.App();

const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';

const producer = new ProducerStack(app, 'CdkdCrossStackSecretProducer', {
  description:
    'Producer stack for issue 1934 integ test - exports a secret-bearing output whose value is a Secrets Manager dynamic reference',
  env: { region },
});

const consumer = new ConsumerStack(app, 'CdkdCrossStackSecretConsumer', {
  description:
    'Consumer stack for issue 1934 integ test - imports the secret-bearing export into an SSM parameter',
  env: { region },
});

// `Fn.importValue` creates no stack dependency; without this, `deploy --all` can race consumer and
// producer.
consumer.addDependency(producer);

const chainConsumer = new ChainConsumerStack(app, 'CdkdCrossStackSecretChainConsumer', {
  description:
    'Chain consumer for issue 2146 integ test - imports the consumer stack re-export, two hops from the secret',
  env: { region },
});

chainConsumer.addDependency(consumer);

if (process.env.CDKD_TEST_7097 === '1') {
  const exportName = process.env.CDKD_7097_EXPORT_NAME ?? 'cdkd-7097-piece';
  const producer7097 = new Producer7097Stack(app, 'CdkdCrossStackSecret7097Producer', {
    env: { region },
    pinParam: process.env.CDKD_7097_PIN_PARAM ?? '/cdkd-integ-7097/pin',
    longParam: process.env.CDKD_7097_LONG_PARAM ?? '/cdkd-integ-7097/long',
    exportName,
  });
  const consumer7097 = new Consumer7097Stack(app, 'CdkdCrossStackSecret7097Consumer', {
    env: { region },
    exportName,
    parameterName: process.env.CDKD_7097_READER_PARAM ?? '/cdkd-integ-7097/reader',
  });
  consumer7097.addDependency(producer7097);
}
