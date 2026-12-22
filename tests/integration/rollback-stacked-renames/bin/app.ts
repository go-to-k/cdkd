#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackStackedRenamesStack } from '../lib/rollback-stacked-renames-stack.ts';

const app = new cdk.App();
new RollbackStackedRenamesStack(app, 'CdkdRollbackStackedRenamesExample', {
  description: 'cdkd rollback over two kept --no-rollback renames integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
