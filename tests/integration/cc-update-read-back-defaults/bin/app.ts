#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcUpdateReadBackDefaultsStack } from '../lib/cc-update-read-back-defaults-stack.ts';

const app = new cdk.App();
for (const subject of ['Delivery', 'Asg', 'Volume', 'GlobalTable', 'Distribution']) {
  new CcUpdateReadBackDefaultsStack(app, `CdkdCcDefaults${subject}Example`, subject, {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
  });
}
