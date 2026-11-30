#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RenamedNamedTableStack } from '../lib/renamed-named-table-stack.ts';

const app = new cdk.App();
new RenamedNamedTableStack(app, 'CdkdRenamedNamedTable', {
  description: 'cdkd integ: renamed construct of an explicitly named DynamoDB table',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
