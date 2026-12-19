#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRemovalReadBackGroupsStack } from '../lib/cc-removal-read-back-groups-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcRemovalReadBackGroupsExample';
const run = process.env.CDKD_INTEG_RUN_ID;
new CcRemovalReadBackGroupsStack(app, run ? `${base}-${run}` : base, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
