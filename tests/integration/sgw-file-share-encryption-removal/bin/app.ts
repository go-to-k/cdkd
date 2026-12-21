#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SgwFileShareEncryptionRemovalStack } from '../lib/sgw-file-share-encryption-removal-stack.ts';

const app = new cdk.App();
const base = 'CdkdSgwEncryptionRemoval';
const run = process.env.CDKD_INTEG_RUN_ID;
new SgwFileShareEncryptionRemovalStack(app, run ? `${base}-${run}` : base, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
