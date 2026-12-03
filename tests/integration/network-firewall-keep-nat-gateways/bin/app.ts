#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NetworkFirewallKeepNatGatewaysStack } from '../lib/network-firewall-keep-nat-gateways-stack.ts';

const app = new cdk.App();
new NetworkFirewallKeepNatGatewaysStack(app, 'CdkdNetworkFirewallKeepNatGatewaysExample', {
  description: 'cdkd Network Firewall DeleteAssociatedNatGateways removal + destroy integ (issue 7617)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
