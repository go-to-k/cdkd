#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImportRuleEventBusStack } from '../lib/import-rule-event-bus-stack.ts';

const app = new cdk.App();
new ImportRuleEventBusStack(app, 'CdkdImportRuleEventBusExample', {
  description: 'cdkd import of an EventBridge rule on a custom event bus',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
