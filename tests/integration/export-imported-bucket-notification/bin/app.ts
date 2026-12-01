#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ExportImportedBucketNotificationStack } from '../lib/export-imported-bucket-notification-stack.ts';

const app = new cdk.App();

new ExportImportedBucketNotificationStack(app, 'CdkdExportImportedBucketNotif', {
  env: {
    account: process.env['CDK_DEFAULT_ACCOUNT'],
    region: process.env['CDK_DEFAULT_REGION'],
  },
  description:
    'Real-AWS integ test for `cdkd export` of a notification on an imported bucket (go-to-k/cdkd#7491).',
});
