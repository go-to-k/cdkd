#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SesReceiptRuleHeadStack } from '../lib/ses-receipt-rule-head-stack.ts';

const app = new cdk.App();
new SesReceiptRuleHeadStack(app, 'CdkdSesReceiptRuleHeadExample', {
  description: 'cdkd SES receipt rule After removal integ (#8917)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
