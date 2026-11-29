#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcGlueCatalogEncryptionStack } from '../lib/cc-glue-catalog-encryption-stack.ts';

const app = new cdk.App();
new CcGlueCatalogEncryptionStack(app, 'CdkdCcGlueCatalogEncryptionExample', {
  description:
    'cdkd drift --revert of the account Glue Data Catalog encryption settings, whose read model keeps a KMS key the restored mode refuses',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
