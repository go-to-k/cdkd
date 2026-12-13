#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftSiblingRecaptureSubnetIpv6Stack } from '../lib/drift-sibling-recapture-subnet-ipv6-stack.ts';

const app = new cdk.App();
new DriftSiblingRecaptureSubnetIpv6Stack(app, 'CdkdDriftSiblingRecaptureSubnetIpv6Example', {
  description: 'cdkd subnet IPv6 CIDR re-captured on a parent update drift integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
