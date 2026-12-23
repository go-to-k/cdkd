#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DataLakeSettingsStack } from '../lib/data-lake-settings-stack.ts';

const app = new cdk.App();
new DataLakeSettingsStack(app, 'CdkdDataLakeSettingsExample', {
  description: 'cdkd data lake settings integ (#8998)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
