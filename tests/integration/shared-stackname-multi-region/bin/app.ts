#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ProducerStack, ConsumerStack, NamedProducerStack } from '../lib/shared-stackname-multi-region-stack.ts';

const app = new cdk.App();

const regionA = process.env['CDKD_IT_5176_REGION_A'] ?? 'us-east-1';
const regionB = process.env['CDKD_IT_5176_REGION_B'] ?? 'us-west-2';

// Both Stages use the same stackNames on purpose, so both regions publish the same export name.
for (const [stageId, region] of [
  ['RegionA', regionA],
  ['RegionB', regionB],
] as const) {
  const stage = new cdk.Stage(app, stageId, { env: { region } });
  const producer = new ProducerStack(stage, 'Producer', {
    stackName: 'CdkdSharedName5176',
    description: 'cdkd issue #5176: producer, one per region under a shared stackName',
  });
  // #9249: each region's producer of one export name has its own stackName.
  const named = new NamedProducerStack(stage, 'NamedProducer', {
    stackName: `CdkdNamedProducer9249${stageId}`,
    description: 'cdkd issue #9249: producer of one export name, named per region',
  });
  const consumer = new ConsumerStack(stage, 'Consumer', {
    stackName: 'CdkdSharedConsumer5176',
    description: 'cdkd issue #5176: consumer, one per region under a shared stackName',
    producerParameterName: producer.parameter.parameterName,
  });
  consumer.addDependency(named);
}
