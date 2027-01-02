#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImportMigrateOver100ResourcesStack } from '../lib/import-migrate-over-100-resources-stack.ts';

const app = new cdk.App();
new ImportMigrateOver100ResourcesStack(app, 'CdkdImportMigrateOver100ResourcesExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
