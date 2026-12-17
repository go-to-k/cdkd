#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RedshiftServerlessSnapshotCopyStack } from '../lib/redshift-serverless-snapshot-copy-stack.ts';

const app = new cdk.App();
const base = 'CdkdRedshiftServerlessSnapshotCopyExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new RedshiftServerlessSnapshotCopyStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
