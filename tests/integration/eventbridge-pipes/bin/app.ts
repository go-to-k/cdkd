#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EventbridgePipesStack } from '../lib/eventbridge-pipes-stack.ts';

const app = new cdk.App();
// The late-grant phase (go-to-k/cdkd#7652) is its own stack: its queues need
// fresh names, since SQS refuses a name deleted less than 60 s before.
const lateGrant = process.env.CDKD_TEST_LATE_GRANT === 'true';
new EventbridgePipesStack(app, lateGrant ? 'CdkdEventbridgePipesLateGrant' : 'CdkdEventbridgePipesExample', {
  description: 'cdkd EventBridge Pipes (SQS->SNS, SDK provider) integ probe',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
