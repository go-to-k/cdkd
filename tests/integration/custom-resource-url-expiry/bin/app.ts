#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { UrlExpiryStack } from '../lib/url-expiry-stack.ts';

const app = new cdk.App();
new UrlExpiryStack(app, 'CdkdCrUrlExpiry', {
  description: 'an async custom resource that outlives the credentials behind its URL (#9785)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
