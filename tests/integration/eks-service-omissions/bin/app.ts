#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EksServiceOmissionsStack } from '../lib/eks-service-omissions-stack.ts';

const app = new cdk.App();
const base = 'CdkdEksServiceOmissionsExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new EksServiceOmissionsStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
