#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcCognitoRemovalsStack } from '../lib/cc-cognito-removals-stack.ts';

const app = new cdk.App();
new CcCognitoRemovalsStack(app, 'CdkdCcCognitoRemovalsExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
