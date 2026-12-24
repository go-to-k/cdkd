#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftUnreadPropertiesStack } from '../lib/drift-unread-properties-stack.ts';

const app = new cdk.App();

new DriftUnreadPropertiesStack(app, 'CdkdDriftUnreadPropertiesExample', {
  description: 'cdkd integ: drift with a property AWS refused to return, and policies added outside cdkd (go-to-k/cdkd#9150)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
