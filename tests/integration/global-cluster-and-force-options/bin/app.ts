#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GlobalClusterAndForceOptionsStack } from '../lib/global-cluster-and-force-options-stack.ts';

const app = new cdk.App();
new GlobalClusterAndForceOptionsStack(app, 'CdkdGlobalClusterAndForceOptionsExample', {
  description: 'cdkd write-only delete options integ (issue 7547)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
