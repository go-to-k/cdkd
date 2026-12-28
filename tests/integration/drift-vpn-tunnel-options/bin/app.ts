#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftVpnTunnelOptionsStack } from '../lib/drift-vpn-tunnel-options-stack.ts';

const app = new cdk.App();

new DriftVpnTunnelOptionsStack(app, 'CdkdDriftVpnTunnelOptionsExample', {
  description: 'cdkd integ: drift --revert puts VPN tunnel options back (go-to-k/cdkd#9614)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
