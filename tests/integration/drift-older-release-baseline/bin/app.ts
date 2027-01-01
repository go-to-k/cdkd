#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftOlderReleaseBaselineStack } from '../lib/drift-older-release-baseline-stack.ts';

const app = new cdk.App();
new DriftOlderReleaseBaselineStack(app, 'CdkdDriftOlderReleaseBaseline', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
