#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftUnappliedUpdateStack } from '../lib/drift-unapplied-update-stack.ts';

const app = new cdk.App();
new DriftUnappliedUpdateStack(app, 'CdkdDriftUnappliedUpdateExample', {
  description: 'cdkd drift reports an update AWS never applied (go-to-k/cdkd#8610)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
