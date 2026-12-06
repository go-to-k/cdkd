#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApigwParallelDeploymentsStack } from '../lib/apigw-parallel-deployments-stack.ts';

const app = new cdk.App();
new ApigwParallelDeploymentsStack(app, 'CdkdApigwParallelDeploymentsExample', {
  description: 'cdkd: five API Gateway deployments of one REST API created in parallel (issue #7793)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
