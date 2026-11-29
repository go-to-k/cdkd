#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DiffPrefixMigrationStack } from '../lib/diff-prefix-migration-stack.ts';

const app = new cdk.App();
new DiffPrefixMigrationStack(app, 'CdkdDiffPrefixMigrationExample', {
  description: 'cdkd diff previews the renames a dropped stack-name prefix makes',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
