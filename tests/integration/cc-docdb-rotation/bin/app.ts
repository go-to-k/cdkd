#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcDocdbRotationStack } from '../lib/cc-docdb-rotation-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcDocdbRotationExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcDocdbRotationStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
