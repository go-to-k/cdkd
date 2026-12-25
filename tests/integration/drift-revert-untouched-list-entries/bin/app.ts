#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertUntouchedListEntriesStack } from '../lib/drift-revert-untouched-list-entries-stack.ts';

const app = new cdk.App();

new DriftRevertUntouchedListEntriesStack(app, 'CdkdDriftUntouchedListEntries', {
  description:
    'cdkd integ: drift --revert after a deploy that changed a list holding entries added outside cdkd (go-to-k/cdkd#9335)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
