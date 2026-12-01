#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ForceDeleteOptionsStack } from '../lib/force-delete-options-stack.ts';

const app = new cdk.App();
new ForceDeleteOptionsStack(app, 'CdkdForceDeleteOptionsExample', {
  description: 'cdkd write-only force / pending-window delete options integ (issue 7515)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
