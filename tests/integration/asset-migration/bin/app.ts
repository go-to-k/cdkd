#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  AssetMigrationStack,
  AssetMigrationImageStack,
  AssetMigrationImportStack,
} from '../lib/asset-migration-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new AssetMigrationStack(app, 'CdkdAssetMigrationStack', { env });
new AssetMigrationImageStack(app, 'CdkdAssetMigrationImageStack', { env });
new AssetMigrationImportStack(app, 'CdkdAssetMigrationImportStack', { env });
