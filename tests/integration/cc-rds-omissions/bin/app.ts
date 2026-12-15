#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRdsOmissionsStack } from '../lib/cc-rds-omissions-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcRdsOmissionsExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcRdsOmissionsStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
