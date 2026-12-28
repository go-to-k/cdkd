#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ServiceCatalogServiceActionUpdateStack } from '../lib/servicecatalog-service-action-update-stack.ts';

const app = new cdk.App();
new ServiceCatalogServiceActionUpdateStack(app, 'CdkdServiceCatalogServiceActionUpdateExample', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
