#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { PolicyIntrinsicsStack } from '../lib/policy-intrinsics-stack.ts';

const app = new cdk.App();
new PolicyIntrinsicsStack(app, 'CdkdIntegPolicyFn', {
  description: 'cdkd policy intrinsics integ (Fn::If / Ref / Fn::FindInMap policies)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
