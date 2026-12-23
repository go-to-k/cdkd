#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KeyHolderStack, UserOwnerStack } from '../lib/access-key-foreign-user-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new UserOwnerStack(app, 'CdkdForeignKeyUserOwner', {
  description: 'cdkd foreign access key user integ: owns the IAM user (go-to-k/cdkd#8902)',
  env,
});
new KeyHolderStack(app, 'CdkdForeignKeyHolder', {
  description: 'cdkd foreign access key user integ: owns an access key on that user (go-to-k/cdkd#8902)',
  env,
});
