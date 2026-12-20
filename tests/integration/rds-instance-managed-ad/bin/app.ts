#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsInstanceManagedAdStack } from '../lib/rds-instance-managed-ad-stack.ts';

const app = new cdk.App();
new RdsInstanceManagedAdStack(app, 'CdkdRdsInstanceManagedAdExample', {
  description:
    'cdkd RDS DBInstance joined to AWS Managed Microsoft AD: Cloud Control updates (go-to-k/cdkd#8730)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
