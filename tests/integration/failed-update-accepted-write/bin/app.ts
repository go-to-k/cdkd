#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FailedUpdateAcceptedWriteStack } from '../lib/failed-update-accepted-write-stack.ts';

const app = new cdk.App();
new FailedUpdateAcceptedWriteStack(app, 'CdkdFailedUpdateAcceptedWrite', {
  description: 'cdkd reverts what a failed SDK update already sent integ (go-to-k/cdkd#9326)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
