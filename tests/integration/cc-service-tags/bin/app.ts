#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcServiceTagsStack } from '../lib/cc-service-tags-stack.ts';

const app = new cdk.App();
new CcServiceTagsStack(app, 'CdkdCcServiceTagsExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
