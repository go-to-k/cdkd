#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRemovalCfnCompletesStack } from '../lib/cc-removal-cfn-completes-stack.ts';

const app = new cdk.App();
new CcRemovalCfnCompletesStack(app, process.env.CRC_STACK ?? 'CdkdCcRemovalCfnCompletes', {
  description: 'cdkd removals CloudFormation completes (issue #8874)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
