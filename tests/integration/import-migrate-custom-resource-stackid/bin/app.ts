#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImportMigrateCustomResourceStackIdStack } from '../lib/import-migrate-custom-resource-stackid-stack.ts';

const app = new cdk.App();
new ImportMigrateCustomResourceStackIdStack(app, 'CdkdImportMigrateCrStackIdExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
