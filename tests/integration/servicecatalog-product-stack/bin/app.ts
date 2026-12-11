#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ServicecatalogProductStackStack } from '../lib/servicecatalog-product-stack-stack.ts';

const app = new cdk.App();
new ServicecatalogProductStackStack(app, 'CdkdServicecatalogProductStackExample', {
  description: 'cdkd Service Catalog ProductStack template asset integ probe (issue #8027)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
