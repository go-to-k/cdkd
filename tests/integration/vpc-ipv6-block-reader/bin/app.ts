#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { VpcIpv6BlockReaderStack } from '../lib/vpc-ipv6-block-reader-stack.ts';

const app = new cdk.App();
new VpcIpv6BlockReaderStack(app, 'CdkdVpcIpv6BlockReaderExample', {
  description: 'cdkd integ: readers of a VPC IPv6 block wait for the block (issue 9507)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
