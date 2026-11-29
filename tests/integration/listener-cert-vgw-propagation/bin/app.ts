#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ListenerCertVgwPropagationStack } from '../lib/listener-cert-vgw-propagation-stack.ts';

const app = new cdk.App();
new ListenerCertVgwPropagationStack(app, 'CdkdListenerCertVgwPropagationExample', {
  description:
    'ELBv2 ListenerCertificate + EC2 VPNGatewayRoutePropagation, both NON_PROVISIONABLE in Cloud Control (issue #7236)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
