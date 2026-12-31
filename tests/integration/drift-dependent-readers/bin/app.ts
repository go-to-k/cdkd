#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftDependentReadersStack } from '../lib/drift-dependent-readers-stack.ts';

const app = new cdk.App();
new DriftDependentReadersStack(app, 'CdkdDriftDependentReadersExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
