#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ReplaceDeleteFirstFailedRollbackStack } from '../lib/replace-delete-first-failed-rollback-stack.ts';

const app = new cdk.App();
new ReplaceDeleteFirstFailedRollbackStack(app, 'CdkdReplaceDeleteFirstFailedRollbackExample', {
  description: 'cdkd rollback re-creates a role a failed --replace delete-first replacement deleted (issue #7340)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
