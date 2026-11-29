#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DiffSupersededOldCopyStack } from '../lib/diff-superseded-old-copy-stack.ts';

const app = new cdk.App();
new DiffSupersededOldCopyStack(app, 'CdkdDiffSupersededOldCopyExample', {
  description: 'cdkd diff / --require-approval over a superseded old copy integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
