#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertBatchFargateStack } from '../lib/drift-revert-batch-fargate-stack.ts';

const app = new cdk.App();
new DriftRevertBatchFargateStack(app, 'CdkdDriftRevertBatchFargateExample', {
  description: 'cdkd drift --revert on a Fargate Batch compute environment integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
