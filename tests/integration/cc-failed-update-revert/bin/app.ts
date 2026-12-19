#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcFailedUpdateRevertStack } from '../lib/cc-failed-update-revert-stack.ts';

const app = new cdk.App();
new CcFailedUpdateRevertStack(app, 'CdkdCcFailedUpdateRevertExample', {
  description: 'cdkd automatic rollback of a failed Cloud Control update integ (#8642)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
