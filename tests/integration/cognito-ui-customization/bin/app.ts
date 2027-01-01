#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CognitoUiCustomizationStack } from '../lib/cognito-ui-customization-stack.ts';

const app = new cdk.App();
new CognitoUiCustomizationStack(app, 'CdkdCognitoUiCustomizationExample', {
  description: 'cdkd integ: a pool-wide UI customization beside per-client ones',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
