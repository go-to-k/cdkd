#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcClearedSiblingResendStack } from '../lib/cc-cleared-sibling-resend-stack.ts';

const app = new cdk.App();
new CcClearedSiblingResendStack(app, 'CdkdCcClearedSiblingResendExample', {
  description: 'cdkd sends back a declared property an update cleared as a side effect (#8175)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
