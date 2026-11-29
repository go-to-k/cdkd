#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NestedApprovalOrderStack } from '../lib/nested-approval-order-stack.ts';

const app = new cdk.App();
new NestedApprovalOrderStack(app, 'CdkdNestedApprovalOrderExample', {
  description: 'cdkd deploy --require-approval with a nested stack integ probe (#7312)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
