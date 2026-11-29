#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackSkipDeleteFirstStack } from '../lib/rollback-skip-delete-first-stack.ts';

const app = new cdk.App();
new RollbackSkipDeleteFirstStack(app, 'CdkdRollbackSkipDeleteFirstExample', {
  description: 'cdkd automatic rollback that skips a delete-first replacement (go-to-k/cdkd#7343)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
