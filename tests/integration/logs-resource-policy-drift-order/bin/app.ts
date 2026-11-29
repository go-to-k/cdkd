#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LogsResourcePolicyDriftOrderStack } from '../lib/logs-resource-policy-drift-order-stack.ts';

const app = new cdk.App();
new LogsResourcePolicyDriftOrderStack(app, 'CdkdLogsResourcePolicyDriftOrderExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
