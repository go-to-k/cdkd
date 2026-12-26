#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AssetStorageOwnershipStack } from '../lib/asset-storage-ownership-stack.ts';

const app = new cdk.App();
new AssetStorageOwnershipStack(app, 'CdkdAssetStorageOwnershipStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
