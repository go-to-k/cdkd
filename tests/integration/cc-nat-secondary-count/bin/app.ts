#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcNatSecondaryCountStack } from '../lib/cc-nat-secondary-count-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcNatSecondaryCountExample';
const run = process.env.CDKD_INTEG_RUN_ID;
new CcNatSecondaryCountStack(app, run ? `${base}-${run}` : base, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
