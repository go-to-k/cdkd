#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { TagsPropagationStack } from '../lib/tags-propagation-stack.ts';

const app = new cdk.App();

const stack = new TagsPropagationStack(app, 'CdkdTagsPropagationExample', {
  description:
    'Failure-seeking real-AWS integ for STACK-LEVEL tag propagation across many taggable types on both the SDK-provider and Cloud Control API paths',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
  // The queue and parameter also declare CdkdTagShared, and their value must win. verify.sh
  // duplicates these strings; keep in sync.
  tags:
    process.env.CDKD_TEST_STACK_TAGS === '2'
      ? { CdkdStackTag: 'from-stackprops-2' }
      : { CdkdStackTag: 'from-stackprops', CdkdTagShared: 'from-stack' },
});

// Tag keys and values are duplicated in verify.sh; keep in sync.
cdk.Tags.of(app).add('CdkdTagOwner', 'cdkd-integ');
cdk.Tags.of(app).add('CdkdTagEnv', 'test');
cdk.Tags.of(app).add('CdkdTagCostCenter', 'cc-1234');

void stack;
