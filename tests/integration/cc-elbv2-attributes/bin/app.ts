#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcElbv2AttributesStack } from '../lib/cc-elbv2-attributes-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcElbv2AttributesExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcElbv2AttributesStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
