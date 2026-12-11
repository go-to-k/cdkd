#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcLateApplyRollbackStack } from '../lib/cc-late-apply-rollback-stack.ts';

const app = new cdk.App();
new CcLateApplyRollbackStack(app, 'CdkdCcLateApplyRollbackExample', {
  description: 'cdkd Cloud Control late-applied update vs rollback (go-to-k/cdkd#8098) integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
