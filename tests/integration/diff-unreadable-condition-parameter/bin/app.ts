#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  ReaderRoleStack,
  UnreadableConditionStack,
} from '../lib/diff-unreadable-condition-parameter-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new ReaderRoleStack(app, 'CdkdDiffUnreadableConditionRoleExample', { env });
new UnreadableConditionStack(app, 'CdkdDiffUnreadableConditionExample', { env });
