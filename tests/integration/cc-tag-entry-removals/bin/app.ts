#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcTagEntryRemovalsStack } from '../lib/cc-tag-entry-removals-stack.ts';

const app = new cdk.App();
new CcTagEntryRemovalsStack(app, 'CdkdCcTagEntryRemovalsExample', {
  description: 'cdkd removal of tags Cloud Control never reads back (issue #9774)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
