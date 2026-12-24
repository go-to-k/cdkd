#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CreateOnlyTagsStack } from '../lib/create-only-tags-stack.ts';

const app = new cdk.App();
new CreateOnlyTagsStack(app, 'CdkdCreateOnlyTagsExample', {
  description: 'cdkd stack tags on types whose tags are create-only (go-to-k/cdkd#9081)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  tags: JSON.parse(process.env.CDKD_TEST_STACK_TAGS ?? '{}'),
});
