#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EfsReplicationStack } from '../lib/efs-replication-stack.ts';

const app = new cdk.App();
const base = 'CdkdEfsReplicationExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new EfsReplicationStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
