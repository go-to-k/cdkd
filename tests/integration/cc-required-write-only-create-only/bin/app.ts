#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRequiredWriteOnlyCreateOnlyStack } from '../lib/cc-required-write-only-create-only-stack.ts';

const app = new cdk.App();
// A run-unique stack name (verify.sh sets RWC_STACK), so a cleanup can never touch another run's state.
new CcRequiredWriteOnlyCreateOnlyStack(app, process.env.RWC_STACK ?? 'CdkdCcRequiredWriteOnlyCreateOnlyExample', {
  description:
    'cdkd refuses at plan a Cloud Control update of a type whose required key is write-only and create-only (#8754)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
