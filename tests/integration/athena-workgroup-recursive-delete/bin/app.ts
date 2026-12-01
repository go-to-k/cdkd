#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AthenaWorkgroupRecursiveDeleteStack } from '../lib/athena-workgroup-recursive-delete-stack.ts';

const app = new cdk.App();
new AthenaWorkgroupRecursiveDeleteStack(app, 'CdkdAthenaWorkgroupRecursiveDeleteExample', {
  description: 'cdkd Athena WorkGroup RecursiveDeleteOption removal + destroy integ (issue 7514)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
