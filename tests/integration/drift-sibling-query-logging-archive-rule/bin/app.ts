#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftSiblingQueryLoggingArchiveRuleStack } from '../lib/drift-sibling-query-logging-archive-rule-stack.ts';

const app = new cdk.App();
new DriftSiblingQueryLoggingArchiveRuleStack(app, 'CdkdDriftSiblingQueryLoggingArchiveRuleExample', {
  description: 'cdkd Route 53 query logging config and Access Analyzer archive rule sibling drift integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
