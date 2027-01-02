#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DatabaseNameCaseStack } from '../lib/database-name-case-stack.ts';

const app = new cdk.App();
new DatabaseNameCaseStack(app, 'CdkdDatabaseNameCaseExample', {
  description: 'cdkd Ref of database names with upper-case letters (issue #9987)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
