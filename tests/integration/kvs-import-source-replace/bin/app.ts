#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KvsImportSourceReplaceStack } from '../lib/kvs-import-source-replace-stack.ts';

const app = new cdk.App();
new KvsImportSourceReplaceStack(app, 'CdkdKvsImportSourceReplace', {
  description: 'cdkd CloudFront KeyValueStore ImportSource replacement refusal integ (#8047)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
