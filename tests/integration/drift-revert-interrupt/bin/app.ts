#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertInterruptStack } from '../lib/drift-revert-interrupt-stack.ts';

const app = new cdk.App();
new DriftRevertInterruptStack(app, 'CdkdDriftRevertInterruptExample', {
  description: 'cdkd drift --revert stopped with a signal (issue #10004)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
