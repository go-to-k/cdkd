#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CognitoDomainReplaceRevertStack } from '../lib/cognito-domain-replace-revert-stack.ts';

const app = new cdk.App();
new CognitoDomainReplaceRevertStack(app, 'CdkdCognitoDomainReplaceRevertExample', {
  description: 'cdkd integ: revert of a failed user pool replacement',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
