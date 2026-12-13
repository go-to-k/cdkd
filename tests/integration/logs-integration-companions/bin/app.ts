#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LogsIntegrationCompanionsStack } from '../lib/logs-integration-companions-stack.ts';

const app = new cdk.App();
new LogsIntegrationCompanionsStack(app, 'CdkdLogsIntegrationCompanionsExample', {
  description: 'cdkd CloudWatch Logs OpenSearch integration companions integ probe (#8232)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
