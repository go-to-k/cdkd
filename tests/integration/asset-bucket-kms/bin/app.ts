#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AssetBucketKmsStack } from '../lib/asset-bucket-kms-stack.ts';

const app = new cdk.App();
new AssetBucketKmsStack(app, 'CdkdAssetBucketKmsExample', {
  description: 'cdkd asset bucket SSE-KMS integ probe (go-to-k/cdkd#8831)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
