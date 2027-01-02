#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DiffOutputPipeStack } from '../lib/diff-output-pipe-stack.ts';

const app = new cdk.App();
new DiffOutputPipeStack(app, 'CdkdDiffOutputPipeExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
});
