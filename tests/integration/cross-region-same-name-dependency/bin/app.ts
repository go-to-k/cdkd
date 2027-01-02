#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ParamStack, TopicStack } from '../lib/cross-region-same-name-dependency-stack.ts';

const app = new cdk.App();

const regionA = process.env['CDKD_IT_9975_REGION_A'] ?? 'us-east-1';
const regionB = process.env['CDKD_IT_9975_REGION_B'] ?? 'us-west-2';

// One stackName in two Regions, and the second Region reads the first.
const primary = new TopicStack(app, 'Primary', {
  stackName: 'CdkdSameName9975Pair',
  env: { region: regionA },
  crossRegionReferences: true,
});
new ParamStack(app, 'Secondary', {
  stackName: 'CdkdSameName9975Pair',
  env: { region: regionB },
  crossRegionReferences: true,
  parameterName: '/cdkd-9975/secondary',
  value: primary.topic.topicArn,
});

// Another shared stackName with no dependency between the two; `Reader` depends on the one in the
// other Region than its own.
new ParamStack(app, 'TwinA', {
  stackName: 'CdkdSameName9975Twin',
  env: { region: regionA },
  parameterName: '/cdkd-9975/twin',
  value: 'twin-a',
});
const twinB = new ParamStack(app, 'TwinB', {
  stackName: 'CdkdSameName9975Twin',
  env: { region: regionB },
  parameterName: '/cdkd-9975/twin',
  value: 'twin-b',
});
new ParamStack(app, 'Reader', {
  stackName: 'CdkdSameName9975Reader',
  env: { region: regionA },
  parameterName: '/cdkd-9975/reader',
  value: 'reader',
}).addDependency(twinB);
