#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApigwDeploymentStageUpdateStack } from '../lib/apigw-deployment-stage-update-stack.ts';

const app = new cdk.App();
new ApigwDeploymentStageUpdateStack(app, 'CdkdApigwDeploymentStageUpdateExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
