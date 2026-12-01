#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertAutoscalingStack } from '../lib/drift-revert-autoscaling-stack.ts';

const app = new cdk.App();
new DriftRevertAutoscalingStack(app, 'CdkdDriftRevertAutoscalingExample', {
  description: 'cdkd drift --revert on properties Application Auto Scaling owns',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
