#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DiagnoseFailedDeployStack } from '../lib/diagnose-failed-deploy-stack.ts';

const app = new cdk.App();
new DiagnoseFailedDeployStack(app, 'CdkdDiagnoseFailedDeployExample', {
  description: 'cdkd diagnose integ (issue #9020)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
