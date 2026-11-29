#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DestroyCrProviderLogGroupStack } from '../lib/destroy-cr-provider-log-group-stack.ts';

const app = new cdk.App();
new DestroyCrProviderLogGroupStack(app, 'CdkdDestroyCrProviderLogGroupExample', {
  description: 'cdkd destroy: no log group re-created by a cr.Provider handler late logs (#7272)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
