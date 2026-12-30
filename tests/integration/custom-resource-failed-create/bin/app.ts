#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FailedCreateStack } from '../lib/failed-create-stack.ts';

const app = new cdk.App();
new FailedCreateStack(app, 'CdkdCrFailedCreate', {
  description: 'a custom resource whose Create fails after it made something (#9792)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
