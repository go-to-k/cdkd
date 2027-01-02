#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DestroyBusyEksClusterStack } from '../lib/destroy-busy-eks-cluster-stack.ts';

const app = new cdk.App();
const base = 'CdkdDestroyBusyEksClusterExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new DestroyBusyEksClusterStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
