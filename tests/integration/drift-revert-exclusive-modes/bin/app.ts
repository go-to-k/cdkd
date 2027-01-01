#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertExclusiveModesStack } from '../lib/drift-revert-exclusive-modes-stack.ts';

const app = new cdk.App();
new DriftRevertExclusiveModesStack(app, 'CdkdDriftRevertExclusiveModes', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
