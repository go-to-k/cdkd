#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcNatSecondaryCountStack } from '../lib/cc-nat-secondary-count-stack.ts';

const app = new cdk.App();
new CcNatSecondaryCountStack(app, 'CdkdCcNatSecondaryCountExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
