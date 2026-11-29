#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  LogsResourcePolicyDriftOrderGroupStack,
  LogsResourcePolicyDriftOrderStack,
} from '../lib/logs-resource-policy-drift-order-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new LogsResourcePolicyDriftOrderStack(app, 'CdkdLogsResourcePolicyDriftOrderExample', { env });
new LogsResourcePolicyDriftOrderGroupStack(app, 'CdkdLogsResourcePolicyDriftOrderGroupExample', {
  env,
});
