#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcDeclaredReadOnlyCreateStack } from '../lib/cc-declared-read-only-create-stack.ts';

const app = new cdk.App();
new CcDeclaredReadOnlyCreateStack(app, 'CdkdCcDeclaredReadOnlyCreateExample', {
  description: 'cdkd declared read-only create integ (issue #9059)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
