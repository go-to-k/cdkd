#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FirehoseKmsRefusedCreateStack } from '../lib/firehose-kms-refused-create-stack.ts';

const app = new cdk.App();
new FirehoseKmsRefusedCreateStack(app, 'CdkdFirehoseKmsRefusedCreateExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
