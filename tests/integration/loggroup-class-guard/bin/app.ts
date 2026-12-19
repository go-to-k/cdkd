#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LoggroupClassGuardStack } from '../lib/loggroup-class-guard-stack.ts';

const app = new cdk.App();
new LoggroupClassGuardStack(app, 'CdkdLoggroupClassGuardExample', {
  description: 'cdkd LogGroupClass replacement (stateful guard, SDK and Cloud Control routes) integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
