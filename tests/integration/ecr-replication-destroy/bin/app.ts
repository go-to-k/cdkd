#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcrReplicationDestroyStack } from '../lib/ecr-replication-destroy-stack.ts';

const app = new cdk.App();
const base = 'CdkdEcrReplicationDestroyExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new EcrReplicationDestroyStack(app, runId ? `${base}-${runId}` : base, {
  description: 'cdkd ECR registry replication destroy names the replicated repositories (#8546)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
