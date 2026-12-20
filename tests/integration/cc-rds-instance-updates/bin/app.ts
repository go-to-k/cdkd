#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRdsInstanceUpdatesStack } from '../lib/cc-rds-instance-updates-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcRdsInstanceUpdatesExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcRdsInstanceUpdatesStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
