#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { S3AclCcMoveDiffStack } from '../lib/s3-acl-cc-move-diff-stack.ts';

const app = new cdk.App();
new S3AclCcMoveDiffStack(app, 'CdkdS3AclCcMoveDiff', {
  description: 'cdkd S3 bucket moved to Cloud Control diffs clean integ (go-to-k/cdkd#9300)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
