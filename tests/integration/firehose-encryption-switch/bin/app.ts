#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FirehoseEncryptionSwitchStack } from '../lib/firehose-encryption-switch-stack.ts';

const app = new cdk.App();
new FirehoseEncryptionSwitchStack(app, 'CdkdFirehoseEncryptionSwitchExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
