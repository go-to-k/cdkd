#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CustomerProfilesIntentDefinitionStack } from '../lib/customer-profiles-intent-definition-stack.ts';

const app = new cdk.App();
new CustomerProfilesIntentDefinitionStack(app, 'CdkdCustomerProfilesIntentDefinitionExample', {
  description: 'A Customer Profiles intent definition through deploy, update, destroy and export',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
