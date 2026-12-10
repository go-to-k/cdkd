#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertCreateOnlyStack } from '../lib/drift-revert-create-only-stack.ts';

const app = new cdk.App();

new DriftRevertCreateOnlyStack(app, 'CdkdDriftRevertCreateOnlyExample', {
  description: 'cdkd integ: drift --revert refuses a drifted create-only property (go-to-k/cdkd#7989)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
