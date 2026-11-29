#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Wafv2SetsUpdateStack } from '../lib/wafv2-sets-update-stack.ts';

const app = new cdk.App();
new Wafv2SetsUpdateStack(app, 'CdkdWafv2SetsUpdateExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
