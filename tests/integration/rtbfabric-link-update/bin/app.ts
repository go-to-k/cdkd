#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RtbfabricLinkUpdateStack } from '../lib/rtbfabric-link-update-stack.ts';

const app = new cdk.App();
new RtbfabricLinkUpdateStack(app, 'CdkdRtbfabricLinkUpdateExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
