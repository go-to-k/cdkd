#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsLateAppliedUpdateStack } from '../lib/rds-late-applied-update-stack.ts';

const app = new cdk.App();
new RdsLateAppliedUpdateStack(app, 'CdkdRdsLateAppliedUpdateExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
