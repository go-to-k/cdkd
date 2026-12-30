#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ResponseWaitStack } from '../lib/response-wait-stack.ts';

const app = new cdk.App();
new ResponseWaitStack(app, 'CdkdCrResponseWait', {
  description: 'how long a custom resource handler is waited for (#9809)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
