#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RedshiftServerlessSystemTablesStack } from '../lib/redshift-serverless-system-tables-stack.ts';

const app = new cdk.App();
new RedshiftServerlessSystemTablesStack(app, 'CdkdRedshiftSystemTablesExample', {
  description: 'cdkd integ: Redshift Serverless SystemTableIntegration and its removal (PR 9015)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
