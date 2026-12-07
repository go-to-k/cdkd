#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KinesisVideoEmptyTagsUpdateStack } from '../lib/kinesisvideo-empty-tags-update-stack.ts';

const app = new cdk.App();
new KinesisVideoEmptyTagsUpdateStack(app, 'CdkdKinesisVideoEmptyTagsUpdate', {
  description: 'cdkd Kinesis Video stream and signaling channel without Tags, update and revert (issue #7798)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
