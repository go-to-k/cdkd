#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcKeptRemovalOmissionStack } from '../lib/cc-kept-removal-omission-stack.ts';

const app = new cdk.App();
new CcKeptRemovalOmissionStack(app, 'CdkdCcKeptRemovalOmissionExample', {
  description: 'cdkd keeps a removed property CloudFormation keeps but Cloud Control cannot remove (#8169)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
