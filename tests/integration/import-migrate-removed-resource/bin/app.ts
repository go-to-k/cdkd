#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImportMigrateRemovedResourceStack } from '../lib/import-migrate-removed-resource-stack.ts';

const app = new cdk.App();
new ImportMigrateRemovedResourceStack(app, 'CdkdImportMigrateRemovedExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
