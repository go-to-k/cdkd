#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CreateOnlyResolvedMoveStack } from '../lib/create-only-resolved-move-stack.ts';

const app = new cdk.App();
new CreateOnlyResolvedMoveStack(app, 'CdkdCreateOnlyResolvedMoveExample', {
  description: 'cdkd create-only values that move once resolved (go-to-k/cdkd#8609)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
