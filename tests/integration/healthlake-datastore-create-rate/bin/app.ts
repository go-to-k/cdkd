#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { HealthLakeDatastoreCreateRateStack } from '../lib/healthlake-datastore-create-rate-stack.ts';

const app = new cdk.App();
new HealthLakeDatastoreCreateRateStack(app, 'CdkdHealthLakeDatastoreCreateRateExample', {
  env: { account: process.env['CDK_DEFAULT_ACCOUNT'], region: process.env['CDK_DEFAULT_REGION'] },
});
