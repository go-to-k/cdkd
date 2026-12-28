#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  CognitoRemoveProtectionTempPasswordStack,
  CognitoValidityRollbackStack,
} from '../lib/cognito-remove-protection-temp-password-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new CognitoRemoveProtectionTempPasswordStack(app, 'CdkdCognitoRemoveProtectionTempPasswordExample', {
  description: 'cdkd --remove-protection on a Cognito user pool with a temporary-password validity (issue #6548)',
  env,
});
new CognitoValidityRollbackStack(app, 'CdkdCognitoRemoveProtectionTempPasswordExampleRollback', {
  description: 'cdkd rollback to a template with only UnusedAccountValidityDays (issue #9568)',
  env,
});
