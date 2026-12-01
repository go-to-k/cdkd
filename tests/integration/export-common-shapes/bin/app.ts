#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ExportCommonShapesStack } from '../lib/export-common-shapes-stack.ts';

const app = new cdk.App();

new ExportCommonShapesStack(app, 'CdkdExportCommonShapesExample', {
  env: {
    account: process.env['CDK_DEFAULT_ACCOUNT'],
    region: process.env['CDK_DEFAULT_REGION'],
  },
  description: 'Real-AWS integ test for `cdkd export` over everyday CDK shapes (go-to-k/cdkd#7437).',
});
