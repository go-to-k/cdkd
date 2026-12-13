#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ServicecatalogProvisionedProductTagsStack } from '../lib/servicecatalog-provisioned-product-tags-stack.ts';

const app = new cdk.App();
new ServicecatalogProvisionedProductTagsStack(app, 'CdkdServicecatalogPpTagsExample', {
  description: 'cdkd Service Catalog provisioned product Tags update integ probe (issue #8180)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
