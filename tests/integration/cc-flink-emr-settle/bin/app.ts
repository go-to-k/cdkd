#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcFlinkEmrSettleStack } from '../lib/cc-flink-emr-settle-stack.ts';

const app = new cdk.App();
new CcFlinkEmrSettleStack(app, 'CdkdCcFlinkEmrSettleExample', {
  description: 'cdkd Flink and EMR Serverless updates that must settle',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
