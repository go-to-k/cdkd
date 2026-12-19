#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcReadBackResendsStack } from '../lib/cc-read-back-resends-stack.ts';

const app = new cdk.App();
new CcReadBackResendsStack(app, 'CdkdCcReadBackResendsExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
