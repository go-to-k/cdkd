#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ReappliedInputsStack } from '../lib/cc-write-only-reapplied-inputs-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcWriteOnlyReappliedInputsExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new ReappliedInputsStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
