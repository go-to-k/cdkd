#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcWriteOnlyListRemovalsStack } from '../lib/cc-write-only-list-removals-stack.ts';

const app = new cdk.App();
new CcWriteOnlyListRemovalsStack(app, 'CdkdCcWriteOnlyListRemovalsExample', {
  description: 'cdkd removal of entries from lists Cloud Control never reads back (issue #9761)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
