#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackSplitInlinePolicyFailedReaderStack } from '../lib/rollback-split-inline-policy-failed-reader-stack.ts';

const app = new cdk.App();
new RollbackSplitInlinePolicyFailedReaderStack(app, 'CdkdRollbackSplitInlineReader', {
  description: 'cdkd rollback warns of a reader left naming a deleted inline policy copy (#9531)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
