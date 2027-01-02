#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FsxRouteTablesStack } from '../lib/fsx-route-tables-stack.ts';

const app = new cdk.App();
new FsxRouteTablesStack(app, `CdkdFsxRouteTablesExample${process.env.CDKD_TEST_RUN_ID ?? ''}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
