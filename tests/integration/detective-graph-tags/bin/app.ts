#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DetectiveGraphTagsStack } from '../lib/detective-graph-tags-stack.ts';

const app = new cdk.App();
new DetectiveGraphTagsStack(app, 'CdkdDetectiveGraphTagsExample', {
  description: 'cdkd Detective graph tags integ (#8999)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
