#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ParameterHeldReferenceStack } from '../lib/parameter-held-reference-stack.ts';

const app = new cdk.App();
new ParameterHeldReferenceStack(app, 'CdkdParameterHeldReferenceExample', {
  description: 'cdkd dynamic references held by parameters and mappings integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
