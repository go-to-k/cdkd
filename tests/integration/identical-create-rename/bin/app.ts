#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IdenticalCreateRenameStack } from '../lib/identical-create-rename-stack.ts';

const app = new cdk.App();
new IdenticalCreateRenameStack(app, 'CdkdIdenticalCreateExample', {
  description: 'cdkd identical-create rename integ (go-to-k/cdkd#9709)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
