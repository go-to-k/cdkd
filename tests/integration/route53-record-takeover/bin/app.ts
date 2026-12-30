#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Route53RecordTakeoverStack } from '../lib/route53-record-takeover-stack.ts';

const app = new cdk.App();
new Route53RecordTakeoverStack(app, 'CdkdRoute53RecordTakeoverExample', {
  description: 'cdkd Route 53 record handed to another construct',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
