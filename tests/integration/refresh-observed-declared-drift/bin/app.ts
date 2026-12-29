#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RefreshObservedDeclaredDriftStack } from '../lib/refresh-observed-declared-drift-stack.ts';

const app = new cdk.App();
new RefreshObservedDeclaredDriftStack(app, 'CdkdRefreshObservedDeclaredDrift', {
  description:
    'cdkd state refresh-observed keeps a declared property changed outside cdkd in the drift baseline (issue #9580)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
