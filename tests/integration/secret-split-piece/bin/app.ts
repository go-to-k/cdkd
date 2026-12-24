#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SecretSplitPieceStack } from '../lib/secret-split-piece-stack.ts';

const app = new cdk.App();

new SecretSplitPieceStack(app, 'CdkdSecretSplitPieceExample', {
  description: 'cdkd fixture: a whole secret reference changed to its first piece',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
