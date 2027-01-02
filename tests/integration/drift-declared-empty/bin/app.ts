#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftDeclaredEmptyStack } from '../lib/drift-declared-empty-stack.ts';

const app = new cdk.App();
new DriftDeclaredEmptyStack(app, 'CdkdDriftDeclaredEmpty', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
});
