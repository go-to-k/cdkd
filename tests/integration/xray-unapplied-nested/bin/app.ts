#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { XrayUnappliedNestedStack } from '../lib/xray-unapplied-nested-stack.ts';

const app = new cdk.App();
new XrayUnappliedNestedStack(app, 'CdkdXrayUnappliedNestedExample', {
  description: 'cdkd nested unapplied Cloud Control update integ probe (issue #7504)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
