#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SnsSqsPolicyRenameStack } from '../lib/sns-sqs-policy-rename-stack.ts';

const app = new cdk.App();
new SnsSqsPolicyRenameStack(app, 'CdkdSnsSqsPolicyRenameExample', {
  description: 'cdkd SNS subscription / topic policy / queue policy logical-id rename integ',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
