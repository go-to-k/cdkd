#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { S3ConfigurationOrderStack } from '../lib/s3-configuration-order-stack.ts';

const app = new cdk.App();
new S3ConfigurationOrderStack(app, 'CdkdS3ConfigurationOrderExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
