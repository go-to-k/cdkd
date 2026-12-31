#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ExportCompositeIdentifiersStack } from '../lib/export-composite-identifiers-stack.ts';

const app = new cdk.App();
new ExportCompositeIdentifiersStack(app, 'CdkdExportCompositeIdsExample', {
  env: {
    account: process.env['CDK_DEFAULT_ACCOUNT'],
    region: process.env['CDK_DEFAULT_REGION'] ?? 'us-east-1',
  },
});
