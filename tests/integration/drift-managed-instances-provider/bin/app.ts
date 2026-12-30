#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftManagedInstancesProviderStack } from '../lib/drift-managed-instances-provider-stack.ts';

const app = new cdk.App();
new DriftManagedInstancesProviderStack(app, 'CdkdDriftManagedInstancesProviderExample', {
  description: 'cdkd ECS Managed Instances capacity provider drift integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
