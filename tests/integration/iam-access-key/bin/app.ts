#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IamAccessKeyConsumerStack, IamAccessKeyStack } from '../lib/iam-access-key-stack.ts';

const app = new cdk.App();
new IamAccessKeyStack(app, 'CdkdIamAccessKeyExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
// go-to-k/cdkd#7409: imports the main stack's exported SecretAccessKey.
new IamAccessKeyConsumerStack(app, 'CdkdIamAccessKeyConsumer', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
