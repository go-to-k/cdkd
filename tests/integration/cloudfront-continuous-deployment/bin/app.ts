#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CloudFrontContinuousDeploymentStack } from '../lib/cloudfront-continuous-deployment-stack.ts';

const app = new cdk.App();
new CloudFrontContinuousDeploymentStack(app, 'CdkdCfContinuousDeploymentExample', {
  description: 'adding and removing a CloudFront staging distribution and its continuous deployment policy integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
