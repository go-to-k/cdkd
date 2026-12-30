#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcWriteOnlyUnreadRemovalsStack } from '../lib/cc-write-only-unread-removals-stack.ts';

const app = new cdk.App();
new CcWriteOnlyUnreadRemovalsStack(app, process.env.WUR_STACK ?? 'CdkdCcWriteOnlyUnreadRemovals', {
  description: 'cdkd write-only removals CloudFormation completes (issue #9856)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
