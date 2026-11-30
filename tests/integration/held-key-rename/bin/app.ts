#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { HeldKeyRenameStack } from '../lib/held-key-rename-stack.ts';

const app = new cdk.App();
new HeldKeyRenameStack(app, 'CdkdHeldKeyRenameExample', {
  description: 'cdkd held-key create rename integ (go-to-k/cdkd#7372)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
