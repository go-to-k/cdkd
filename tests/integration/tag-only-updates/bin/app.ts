#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { TagOnlyUpdatesStack } from '../lib/tag-only-updates-stack.ts';

const app = new cdk.App();
new TagOnlyUpdatesStack(app, 'CdkdTagOnlyUpdatesExample', {
  description: 'cdkd updates that change only tags (issues #10001, #10002)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
