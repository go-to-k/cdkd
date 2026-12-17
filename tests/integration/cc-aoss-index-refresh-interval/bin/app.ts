#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcAossIndexRefreshIntervalStack } from '../lib/cc-aoss-index-refresh-interval-stack.ts';

const app = new cdk.App();
new CcAossIndexRefreshIntervalStack(app, 'CdkdCcAossIndexRefreshIntervalExample', {
  description: 'cdkd OpenSearch Serverless index RefreshInterval re-send integ probe (#8485)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
