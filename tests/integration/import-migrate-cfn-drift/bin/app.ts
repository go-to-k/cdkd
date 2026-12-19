#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImportMigrateCfnDriftStack } from '../lib/import-migrate-cfn-drift-stack.ts';

const app = new cdk.App();
new ImportMigrateCfnDriftStack(app, 'CdkdImportMigrateCfnDriftExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
