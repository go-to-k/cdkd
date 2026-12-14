#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConnectCampaignsStack } from '../lib/connect-campaigns-stack.ts';

const app = new cdk.App();
new ConnectCampaignsStack(app, 'CdkdConnectCampaignsExample', {
  description: 'cdkd Amazon Connect outbound campaign deletion integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
