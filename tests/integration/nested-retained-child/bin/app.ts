#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NestedRetainedChildStack } from '../lib/nested-retained-child-stack.ts';

const app = new cdk.App();

new NestedRetainedChildStack(app, 'CdkdNestedRetainedChild9241', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description:
    'cdkd nested-stack Retain integ (issue #9241): a Retain-kept nested row becomes a stack of its own; env-gated via CHILD_QUEUE_NAME / INJECT_FAIL',
});
