#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { InlineParentMoveStack } from '../lib/inline-parent-move-stack.ts';

const app = new cdk.App();
new InlineParentMoveStack(app, 'CdkdInlineParentMoveExample', {
  description: 'cdkd child resource moved into its parent property integ (#8920)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
