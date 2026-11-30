#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsParamGroupStorageOptimizationStack } from '../lib/rds-param-group-storage-optimization-stack.ts';

const app = new cdk.App();
new RdsParamGroupStorageOptimizationStack(app, 'CdkdRdsParamGroupStorageOptExample', {
  description:
    'RDS DBInstance parameter group edit plus storage change returns during storage-optimization integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
