#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NestedOldCopyRetryStack } from '../lib/nested-old-copy-retry-stack.ts';

const app = new cdk.App();
new NestedOldCopyRetryStack(app, 'CdkdNestedOldCopyRetryExample', {
  description: 'cdkd retries a nested stack old copy a deploy could not delete integ probe (issue #7243)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
