#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcReadOnlyBlockRemovalsStack } from '../lib/cc-read-only-block-removals-stack.ts';

const app = new cdk.App();
new CcReadOnlyBlockRemovalsStack(app, 'CdkdCcReadOnlyBlockRemovalsExample', {
  description: 'cdkd Cloud Control read-only block removal integ (issue #8797)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
