#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertCloudFrontDependentsStack } from '../lib/drift-revert-cloudfront-dependents-stack.ts';

const app = new cdk.App();
new DriftRevertCloudFrontDependentsStack(app, 'CdkdDriftRevertCfDependentsExample', {
  description: 'cdkd drift --revert on a CloudFront distribution and the policies and function it uses integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
