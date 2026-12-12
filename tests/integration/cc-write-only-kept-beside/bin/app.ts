#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcWriteOnlyKeptBesideStack } from '../lib/cc-write-only-kept-beside-stack.ts';

const app = new cdk.App();
new CcWriteOnlyKeptBesideStack(app, 'CdkdCcWriteOnlyKeptBesideExample', {
  description: 'cdkd Cloud Control update re-sending a write-only key beside an omitted one (#8085)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
