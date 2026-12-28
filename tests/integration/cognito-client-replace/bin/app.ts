#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CognitoClientReplaceStack } from '../lib/cognito-client-replace-stack.ts';

const app = new cdk.App();
new CognitoClientReplaceStack(app, 'CdkdCognitoClientReplaceExample', {
  description: 'cdkd integ: replace a user pool client an identity pool role mapping reads',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
