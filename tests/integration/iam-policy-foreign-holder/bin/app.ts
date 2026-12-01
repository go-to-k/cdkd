#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IamPolicyForeignHolderStack } from '../lib/iam-policy-foreign-holder-stack.ts';

const app = new cdk.App();
new IamPolicyForeignHolderStack(app, 'CdkdIamPolicyForeignHolderExample', {
  description: 'cdkd IAM::Policy create onto a principal already holding a same-named inline policy (#7432)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
