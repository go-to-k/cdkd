#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OrphanReplacedResourceStack } from '../lib/orphan-replaced-resource-stack.ts';

const app = new cdk.App();
new OrphanReplacedResourceStack(app, 'CdkdOrphanReplacedResourceExample', {
  description: 'Orphaning a resource a failed deploy replaced',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
