#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackStackedUpdatesStack } from '../lib/rollback-stacked-updates-stack.ts';

const app = new cdk.App();
new RollbackStackedUpdatesStack(app, 'CdkdRollbackStackedUpdatesExample', {
  description: 'cdkd rollback over two failed updates in a row integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
