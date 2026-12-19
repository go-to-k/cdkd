#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackDeferredOldGoneStack } from '../lib/rollback-deferred-old-gone-stack.ts';

const app = new cdk.App();
new RollbackDeferredOldGoneStack(app, 'CdkdRollbackDeferredOldGoneExample', {
  description: 'cdkd rollback re-creates a replaced role deleted out of band before its readers (issue #8632)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
