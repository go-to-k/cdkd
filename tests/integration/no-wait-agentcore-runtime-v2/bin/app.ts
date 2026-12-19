#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NoWaitAgentcoreRuntimeV2Stack } from '../lib/no-wait-agentcore-runtime-v2-stack.ts';

const app = new cdk.App();
new NoWaitAgentcoreRuntimeV2Stack(app, 'CdkdNoWaitAgentcoreRuntimeV2Example', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
