#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftMirroredValuesStack } from '../lib/drift-mirrored-values-stack.ts';

const app = new cdk.App();
new DriftMirroredValuesStack(app, 'CdkdDriftMirroredValuesExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
