#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackTypeChangeSameIdStack } from '../lib/rollback-type-change-same-id-stack.ts';

const app = new cdk.App();
new RollbackTypeChangeSameIdStack(app, 'CdkdRollbackTypeChangeSameIdExample', {
  description: 'cdkd rollback re-creates a role swapped for a same-named user before its readers (issue #8674)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
