#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ForeignHolderCreatesStack } from '../lib/foreign-holder-creates-stack.ts';

const app = new cdk.App();
new ForeignHolderCreatesStack(app, 'CdkdForeignHolderCreatesExample', {
  description: 'cdkd refuses an ELBv2 Listener or SubnetNetworkAclAssociation create over a holder outside the stack (#7433)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
