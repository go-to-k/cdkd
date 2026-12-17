#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcMrscGlobalTableDestroyStack } from '../lib/cc-mrsc-global-table-destroy-stack.ts';

const app = new cdk.App();
new CcMrscGlobalTableDestroyStack(app, 'CdkdCcMrscGlobalTableDestroyExample', {
  description: 'cdkd destroys a multi-Region strong consistency global table (issue #8541)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
