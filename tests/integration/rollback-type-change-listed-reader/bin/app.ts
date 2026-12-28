#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackTypeChangeListedReaderStack } from '../lib/rollback-type-change-listed-reader-stack.ts';

const app = new cdk.App();
new RollbackTypeChangeListedReaderStack(app, 'CdkdRollbackTypeChangeListed', {
  description: 'cdkd rollback keeps a custom resource its old handler adopts and warns of no listed reader (#9571)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
