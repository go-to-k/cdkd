#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MultiRegionStack } from '../lib/multi-region-stack.ts';

const app = new cdk.App();

// State needs a concrete region; CDKD_INTEG_REGION re-targets the same stack name on the second
// deploy.
const region =
  process.env.CDKD_INTEG_REGION ??
  process.env.CDK_DEFAULT_REGION ??
  process.env.AWS_REGION ??
  'us-east-1';

new MultiRegionStack(app, 'CdkdMultiRegionExample', {
  description:
    'Single-resource fixture stack used by tests/integration/multi-region-same-stack to ' +
    'verify that the same stackName deployed to two regions yields two independent state files.',
  env: { region },
});
