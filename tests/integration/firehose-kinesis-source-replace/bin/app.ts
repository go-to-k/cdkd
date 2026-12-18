#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FirehoseKinesisSourceReplaceStack } from '../lib/firehose-kinesis-source-replace-stack.ts';

const app = new cdk.App();
new FirehoseKinesisSourceReplaceStack(app, 'CdkdFirehoseKinesisSourceReplaceExample', {
  description: 'cdkd Firehose whose Kinesis source stream is replaced (go-to-k/cdkd#8603)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
