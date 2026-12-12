#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcHandlerDefaultNameStack } from '../lib/cc-handler-default-name-stack.ts';

const app = new cdk.App();
new CcHandlerDefaultNameStack(app, process.env.CDKD_INTEG_STACK_NAME ?? 'CdkdCcHandlerDefaultName', {
  description: 'cdkd un-named resources whose Cloud Control handler may pick a digit-first name (issue #8086)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
