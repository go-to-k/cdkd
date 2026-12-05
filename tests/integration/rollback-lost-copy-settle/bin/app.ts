#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackLostCopySettleStack } from '../lib/rollback-lost-copy-settle-stack.ts';

const app = new cdk.App();
new RollbackLostCopySettleStack(app, 'CdkdRollbackLostCopySettleExample', {
  description: 'cdkd rollback settles a revert refused for good over a queue lost before the deploy (issue #7747)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
