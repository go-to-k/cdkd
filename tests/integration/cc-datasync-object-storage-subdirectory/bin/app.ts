#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcDatasyncObjectStorageSubdirectoryStack } from '../lib/cc-datasync-object-storage-subdirectory-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcDatasyncObjectStorageSubdirectoryExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcDatasyncObjectStorageSubdirectoryStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
