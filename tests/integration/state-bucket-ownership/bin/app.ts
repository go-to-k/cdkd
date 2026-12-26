#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StateBucketOwnershipStack } from '../lib/state-bucket-ownership-stack.ts';

const app = new cdk.App();
new StateBucketOwnershipStack(app, 'CdkdStateBucketOwnershipStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
