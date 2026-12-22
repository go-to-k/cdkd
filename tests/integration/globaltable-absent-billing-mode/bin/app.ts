#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GlobalTableAbsentBillingModeStack } from '../lib/globaltable-absent-billing-mode-stack.ts';

const app = new cdk.App();
new GlobalTableAbsentBillingModeStack(app, 'CdkdGlobalTableAbsentBillingMode', {
  description: 'cdkd GlobalTable with no BillingMode is PROVISIONED (issue #8877)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
