#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StateBucketKmsStack } from '../lib/state-bucket-kms-stack.ts';

const app = new cdk.App();
new StateBucketKmsStack(app, 'CdkdStateBucketKmsExample', {
  description: 'cdkd state bucket SSE-KMS integ probe (go-to-k/cdkd#8828, go-to-k/cdkd#8829)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
