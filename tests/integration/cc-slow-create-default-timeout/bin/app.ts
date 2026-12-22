#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcSlowCreateDefaultTimeoutStack } from '../lib/cc-slow-create-default-timeout-stack.ts';

const app = new cdk.App();
new CcSlowCreateDefaultTimeoutStack(app, 'CdkdCcSlowCreateDefaultTimeoutExample', {
  description: 'cdkd integ: a Cloud Control create slower than 30 minutes (issue 8869)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
