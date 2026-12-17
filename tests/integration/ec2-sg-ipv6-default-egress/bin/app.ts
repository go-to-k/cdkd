#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Ec2SgIpv6DefaultEgressStack } from '../lib/ec2-sg-ipv6-default-egress-stack.ts';

const app = new cdk.App();
new Ec2SgIpv6DefaultEgressStack(app, 'CdkdEc2SgIpv6DefaultEgressExample', {
  description: 'cdkd integ: security groups in an IPv6 VPC hold exactly their declared egress (issue 8533)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
