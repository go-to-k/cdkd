#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FinalSnapshotDeleteParametersStack } from '../lib/final-snapshot-delete-parameters-stack.ts';

const app = new cdk.App();
new FinalSnapshotDeleteParametersStack(app, 'CdkdFinalSnapshotDeleteParametersExample', {
  description: 'cdkd write-only final-snapshot delete parameters integ (issue 7515)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
