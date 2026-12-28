#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackDeleteFirstFailedReaderStack } from '../lib/rollback-delete-first-failed-reader-stack.ts';

const app = new cdk.App();
new RollbackDeleteFirstFailedReaderStack(app, 'CdkdRollbackDeleteFirstReader', {
  description: 'cdkd rollback keeps a delete-first new copy a failed reader still names (#9465)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
